"""Offline installation-layout checks, without touching provider plugin registries."""
import json
from pathlib import Path

from package_fixture import ROOT, PackageFixture


class GeneratedPackageTests(PackageFixture):
    def test_each_host_initializes_and_resolves_one_consumer_runtime(self):
        metadata = json.loads((ROOT / "plugin/distribution/package.json").read_text())
        project_ids = set()
        for host in metadata["hosts"]:
            with self.subTest(host=host):
                package = self.generate(host)
                before = self.snapshot()
                located = json.loads(self.cli(package, "location").stdout)
                self.assertEqual(self.snapshot(), before, "location must be read-only")
                if not project_ids:
                    self.assertFalse(located["registered"])
                initialized = self.initialize(package)
                project_ids.add(initialized["projectId"])
                self.assertTrue(initialized["registered"])
                self.assertTrue(Path(initialized["agentsRoot"]).is_dir())
                self.assertTrue(Path(initialized["runtimeRoot"]).is_relative_to(self.home))
                located = json.loads(self.cli(package, "location").stdout)
                for key in ("projectId", "runtimeRoot", "agentsRoot"):
                    self.assertEqual(located[key], initialized[key])
                self.assertFalse((self.consumer / ".agent-factory").exists())
                self.assertFalse((package / ".agent-factory").exists())
        self.assertEqual(len(project_ids), 1, "host changes must retain project identity")
