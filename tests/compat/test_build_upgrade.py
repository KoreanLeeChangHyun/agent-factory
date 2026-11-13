"""Same-base-version package refresh; not a historical-version migration test."""
import json
from pathlib import Path

from package_fixture import PackageFixture


class BuildUpgradeTests(PackageFixture):
    def test_build_replacement_preserves_identity_and_existing_record_bytes(self):
        package = self.generate()
        old_manifest = json.loads((package / ".codex-plugin/plugin.json").read_text())
        original = self.initialize(package)
        # An opaque archived result exercises byte preservation, not schema migration.
        record = Path(original["agentsRoot"]) / "archived-result.md"
        record.write_bytes("기존 결과\nkeep exact bytes\r\n".encode())
        before = self.snapshot()
        self.generate(build="20260102000000")
        new_manifest = json.loads((package / ".codex-plugin/plugin.json").read_text())
        self.assertNotEqual(old_manifest["version"], new_manifest["version"])
        self.assertEqual(old_manifest["version"].split("+")[0], new_manifest["version"].split("+")[0])
        self.assertEqual(self.snapshot(), before)
        renewed = self.initialize(package)
        for key in ("projectId", "runtimeRoot", "agentsRoot"):
            self.assertEqual(renewed[key], original[key])
        self.assertEqual(self.snapshot(), before)
