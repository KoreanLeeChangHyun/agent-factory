"""Provider and worker failures during a run: every run must end in a named state and leave no process behind.

The fake providers never contact a model; they fail, stall or hang at the points a real provider binary can.
"""
import os
import signal
import time

from package_fixture import FAIL_PROVIDER, HANG_PROVIDER, STALL_AFTER_PROBE, PackageFixture

# How long a Main chat may wait for `submit` to answer before the user sees a frozen composer.
SUBMIT_LIMIT = 30


class ProviderFaultTests(PackageFixture):
    def setUp(self):
        super().setUp()
        self.package = self.generate()
        self.initialize(self.package)

    def assert_no_processes(self, limit=10):
        deadline = time.monotonic() + limit
        while (left := self.processes()) and time.monotonic() < deadline:
            time.sleep(0.2)
        self.assertEqual(left, {}, "processes outlived their run")

    def test_failing_provider_ends_the_run_as_failed(self):
        accepted = self.submit(self.package, "main-fail", self.provider("fail-codex", FAIL_PROVIDER))
        self.assertEqual(accepted["status"], "accepted")
        self.assertEqual(self.wait_terminal(self.package, "main-fail", accepted["runId"], limit=30), "failed")
        self.assert_no_processes()

    def test_provider_that_never_starts_is_stopped_by_the_start_timeout(self):
        accepted = self.submit(self.package, "main-stall", self.provider("stall-codex", STALL_AFTER_PROBE),
                               start_timeout=2)
        self.assertEqual(self.wait_terminal(self.package, "main-stall", accepted["runId"], limit=30), "failed")
        self.assert_no_processes()

    def test_hanging_capability_probe_does_not_block_submit(self):
        """A provider binary that hangs on its first call must not freeze the Main chat's submit."""
        started = time.monotonic()
        accepted = self.submit(self.package, "main-hang", self.provider("hang-codex", HANG_PROVIDER),
                               timeout=SUBMIT_LIMIT)
        self.assertLess(time.monotonic() - started, SUBMIT_LIMIT)
        self.assertEqual(self.wait_terminal(self.package, "main-hang", accepted["runId"], limit=30), "failed")
        self.assert_no_processes()

    def test_killed_worker_is_recovered_by_reconcile_and_ends_in_a_named_state(self):
        # First provider start stalls (so the worker is mid-run when it is killed); every later start fails.
        marker = self.base / "provider-started"
        codex = self.provider("once-codex", f'#!/bin/sh\ncase "$2" in generate-json-schema) exit 1;; esac\n'
                                            f'if [ -e "{marker}" ]; then exit 3; fi\n'
                                            f'touch "{marker}"\nexec sleep 300\n')
        accepted = self.submit(self.package, "main-crash", codex, start_timeout=120)
        run_id = accepted["runId"]
        deadline = time.monotonic() + 20
        while not marker.exists():
            self.assertLess(time.monotonic(), deadline, "the provider was never started")
            time.sleep(0.2)
        os.kill(accepted["workerPid"], signal.SIGKILL)
        before = self.run_status(self.package, "main-crash", run_id)
        self.assertNotIn(before, {"completed"}, "a killed worker must not be reported as completed")

        # The runtime declares the worker lost once its heartbeat is older than heartbeatTimeout (20 s by default);
        # reconcile then takes the run over instead of leaving it queued forever.
        deadline = time.monotonic() + 45
        while True:
            recovered = self.json_cli(self.package, "reconcile", "--agent", "main-crash")["runs"]
            if run_id in [entry["runId"] for entry in recovered]:
                break
            self.assertLess(time.monotonic(), deadline, "reconcile never recovered the run of the killed worker")
            time.sleep(1)
        self.assertEqual(self.wait_terminal(self.package, "main-crash", run_id, limit=60), "failed")
        self.assertEqual(self.json_cli(self.package, "reconcile", "--agent", "main-crash")["runs"], [],
                         "a run that already ended must not be resubmitted again")
        self.assert_no_processes()
