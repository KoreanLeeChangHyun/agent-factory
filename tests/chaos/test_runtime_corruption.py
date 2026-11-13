"""Fault injection at the installed CLI boundary; no live runtime is used."""
import json

from package_fixture import PackageFixture


class RuntimeCorruptionTests(PackageFixture):
    def test_invalid_registry_is_refused_without_destroying_data_then_recovers(self):
        package = self.generate()
        original = self.initialize(package)
        registry = self.home / "registry.json"
        valid = registry.read_bytes()
        for broken in (b'{"schemaVersion":', b'{"schemaVersion":999,"projects":{}}'):
            with self.subTest(registry=broken):
                registry.write_bytes(broken)
                before = self.snapshot()
                for action in ("location", "init"):
                    result = self.cli(package, action, success=False)
                    self.assertTrue(result.stdout.strip() or result.stderr.strip())
                    self.assertEqual(self.snapshot(), before)
                registry.write_bytes(valid)
                recovered = json.loads(self.cli(package, "location").stdout)
                self.assertEqual(recovered["projectId"], original["projectId"])
                self.assertEqual(registry.read_bytes(), valid)
