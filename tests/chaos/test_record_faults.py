"""Damaged runtime records and failed writes: errors stay local, nothing is destroyed, the rest keeps working."""
import json
import time

from package_fixture import FAIL_PROVIDER, PackageFixture

LIMITED_WRITER = """
import os
import resource
import signal
import sys

size = int(sys.argv[1])
signal.signal(signal.SIGXFSZ, signal.SIG_IGN)  # Let the writer receive EFBIG.
resource.setrlimit(resource.RLIMIT_FSIZE, (size, size))
os.execv(sys.executable, [sys.executable, *sys.argv[2:]])
"""


class RecordFaultTests(PackageFixture):
    def setUp(self):
        super().setUp()
        self.package = self.generate()
        self.initialize(self.package)
        codex = self.provider("fail-codex", FAIL_PROVIDER)
        self.runs = {}
        for agent in ("main-damaged", "main-healthy"):
            run_id = self.submit(self.package, agent, codex)["runId"]
            self.wait_terminal(self.package, agent, run_id)
            self.runs[agent] = run_id
        # A run shows its terminal status first; its worker then still records the run's lesson facts, the pending
        # lesson item and `pendingLessons` in its state (runs/worker.py `finally`). Snapshots compare a settled home.
        deadline = time.monotonic() + 30
        while (left := self.processes()) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertEqual(left, {}, "the fixture runs' workers did not exit")
        self.agents_root = next(self.home.glob("projects/*/agents"))

    def run_dir(self, agent):
        return self.agents_root / agent / "runs" / self.runs[agent]

    def test_truncated_run_state_is_reported_without_touching_other_records(self):
        state = self.run_dir("main-damaged") / "state.json"
        state.write_bytes(state.read_bytes()[:50])
        before = self.snapshot()
        for action in ("status", "result"):
            with self.subTest(action=action):
                failed = self.cli(self.package, action, "--agent", "main-damaged", "--run-id",
                                  self.runs["main-damaged"], success=False)
                error = json.loads(failed.stdout)["error"]
                self.assertEqual(error["code"], "state_invalid")
                self.assertNotIn("Traceback", failed.stderr)
        self.assertEqual(self.run_status(self.package, "main-healthy", self.runs["main-healthy"]), "failed")
        listed = {agent["agentId"] for agent in self.json_cli(self.package, "list")["agents"]}
        self.assertIn("main-healthy", listed)
        self.assertEqual(self.json_cli(self.package, "reconcile")["runs"], [],
                         "a damaged record must not be resubmitted")
        self.assertEqual(self.snapshot(), before, "reading damaged records must not rewrite or delete anything")

    def test_damaged_agent_session_does_not_hide_the_other_agents(self):
        session = self.agents_root / "main-damaged" / "session.json"
        session.write_text('{"schemaVer')
        before = self.snapshot()
        listed = self.cli(self.package, "list", success=None)
        self.assertNotIn("Traceback", listed.stderr)
        if listed.returncode == 0:
            self.assertIn("main-healthy", {agent["agentId"] for agent in json.loads(listed.stdout)["agents"]})
        self.assertEqual(self.run_status(self.package, "main-healthy", self.runs["main-healthy"]), "failed")
        self.assertEqual(self.snapshot(), before)

    def test_disk_full_during_registration_keeps_the_registry_and_leaves_no_partial_file(self):
        registry = self.home / "registry.json"
        valid = registry.read_bytes()
        other = self.base / "other project"
        other.mkdir()
        self.consumer, original = other, self.consumer
        failed = self.command("-c", LIMITED_WRITER, len(valid) - 1, self.package / "scripts/exec.py",
                              "init", "--project-root", self.consumer, success=False)
        self.assertEqual(json.loads(failed.stdout)["error"]["code"], "runtime_failure")
        self.assertEqual(registry.read_bytes(), valid)
        leftovers = sorted(path.name for path in self.home.iterdir() if path.name.startswith(".registry.json."))
        self.assertEqual(leftovers, [], "a failed atomic write left its partial temporary file behind")
        registered = self.initialize(self.package)
        self.assertTrue(registered["registered"])
        self.consumer = original
        self.assertEqual(self.run_status(self.package, "main-healthy", self.runs["main-healthy"]), "failed")
