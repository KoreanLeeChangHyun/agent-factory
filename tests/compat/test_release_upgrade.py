"""Records written by earlier releases stay readable and byte-identical after upgrading to the current source.

Each earlier release is generated from its Git tag (read with `git archive`, the checkout is untouched), writes real
runtime records through its own public CLI with a fake provider, and is then replaced by the current package.
"""
import tempfile
import unittest
from pathlib import Path

from package_fixture import FAIL_PROVIDER, PackageFixture, extract_tag, release_tags

TAGS = release_tags()


class ReleaseUpgradeTests(PackageFixture):
    sources: dict[str, Path] = {}

    @classmethod
    def setUpClass(cls):
        cls.archive = tempfile.TemporaryDirectory(prefix="af-release-sources-")
        for tag in TAGS:
            cls.sources[tag] = extract_tag(tag, Path(cls.archive.name) / tag)

    @classmethod
    def tearDownClass(cls):
        cls.archive.cleanup()

    def setUp(self):
        super().setUp()
        if not TAGS:
            self.skipTest("no release tag can generate packages")
        self.current = self.generate(build="20990101000000", name="current")

    def old_records(self, tag):
        """A runtime home holding one finished run per agent, written entirely by release `tag`."""
        old = self.generate(port=self.sources[tag] / "distribution/port.py", name=tag)
        identity = self.initialize(old)
        codex = self.provider(f"fail-codex-{tag}", FAIL_PROVIDER)
        runs = {}
        for agent in ("main-old-a", "main-old-b"):
            run_id = self.submit(old, agent, codex)["runId"]
            self.assertEqual(self.wait_terminal(old, agent, run_id), "failed")
            runs[agent] = run_id
        return identity, runs, codex

    def test_each_recent_release_upgrades_without_losing_or_rewriting_records(self):
        for tag in TAGS:
            with self.subTest(release=tag):
                self.home = self.base / f"home-{tag}"
                self.env["AGENT_FACTORY_HOME"] = str(self.home)
                identity, runs, codex = self.old_records(tag)
                before = self.snapshot()

                located = self.json_cli(self.current, "location")
                for key in ("projectId", "runtimeRoot", "agentsRoot"):
                    self.assertEqual(located[key], identity[key])
                listed = {agent["agentId"] for agent in self.json_cli(self.current, "list")["agents"]}
                self.assertTrue(set(runs) <= listed, listed)
                for agent, run_id in runs.items():
                    self.assertEqual(self.run_status(self.current, agent, run_id), "failed")
                    result = self.json_cli(self.current, "result", "--agent", agent, "--run-id", run_id)
                    self.assertEqual(result["run"]["runId"], run_id)
                self.assertEqual(self.json_cli(self.current, "reconcile")["runs"], [],
                                 "finished runs of an earlier release must not be resubmitted")
                self.assertEqual(self.snapshot(), before, "reading earlier records must not rewrite them")

                # The upgraded runtime keeps working on the same agent and leaves the earlier run intact.
                follow_up = self.send(self.current, "main-old-a", codex)["runId"]
                self.assertEqual(self.wait_terminal(self.current, "main-old-a", follow_up), "failed")
                after = self.snapshot()
                changed = sorted(name for name, data in before.items() if after.get(name) != data)
                old_run = f"/runs/{runs['main-old-a']}/"
                self.assertEqual([name for name in changed if old_run in name], [],
                                 "a new run must not rewrite an earlier run's records")
                self.assertEqual([name for name in before if name not in after], [], "records were deleted")


if __name__ == "__main__":
    unittest.main()
