"""Records written by earlier releases stay readable and byte-identical after upgrading to the current source.

Each earlier release is generated from its Git tag (read with `git archive`, the checkout is untouched), writes real
runtime records through its own public CLI with a fake provider, and is then replaced by the current package.
"""
import unittest
from functools import partialmethod

from package_fixture import FAIL_PROVIDER, PackageFixture, extract_tag, release_tags

TAGS = release_tags()


@unittest.skipUnless(TAGS, "no release tag can generate packages")
class ReleaseUpgradeTests(PackageFixture):
    def old_records(self, tag):
        """A runtime home holding one finished run per agent, written entirely by release `tag`."""
        source = extract_tag(tag, self.base / "source")
        old = self.generate(port=source / "distribution/port.py", name=tag)
        identity = self.initialize(old)
        codex = self.provider(f"fail-codex-{tag}", FAIL_PROVIDER)
        runs = {}
        for agent in ("main-old-a", "main-old-b"):
            run_id = self.submit(old, agent, codex)["runId"]
            self.assertEqual(self.wait_terminal(old, agent, run_id), "failed")
            runs[agent] = run_id
        return identity, runs, codex

    def check_upgrade(self, tag):
        current = self.generate(build="20990101000000", name="current")
        identity, runs, codex = self.old_records(tag)
        before = self.snapshot()

        located = self.json_cli(current, "location")
        for key in ("projectId", "runtimeRoot", "agentsRoot"):
            self.assertEqual(located[key], identity[key])
        listed = {agent["agentId"] for agent in self.json_cli(current, "list")["agents"]}
        self.assertTrue(set(runs) <= listed, listed)
        for agent, run_id in runs.items():
            self.assertEqual(self.run_status(current, agent, run_id), "failed")
            result = self.json_cli(current, "result", "--agent", agent, "--run-id", run_id)
            self.assertEqual(result["run"]["runId"], run_id)
        self.assertEqual(self.json_cli(current, "reconcile")["runs"], [],
                         "finished runs of an earlier release must not be resubmitted")
        self.assertEqual(self.snapshot(), before, "reading earlier records must not rewrite them")

        # The upgraded runtime keeps working on the same agent and leaves the earlier run intact.
        follow_up = self.send(current, "main-old-a", codex)["runId"]
        self.assertEqual(self.wait_terminal(current, "main-old-a", follow_up), "failed")
        after = self.snapshot()
        changed = sorted(name for name, data in before.items() if after.get(name) != data)
        old_run = f"/runs/{runs['main-old-a']}/"
        self.assertEqual([name for name in changed if old_run in name], [],
                         "a new run must not rewrite an earlier run's records")
        self.assertEqual([name for name in before if name not in after], [], "records were deleted")


# Expose one unittest case per tag so pytest-xdist can schedule each release separately.
# With no usable tags, discovery still reports the class-level skip.
for release in TAGS or ["no_release_tags"]:
    setattr(ReleaseUpgradeTests, f"test_upgrade_from_{release}", partialmethod(ReleaseUpgradeTests.check_upgrade, release))


if __name__ == "__main__":
    unittest.main()
