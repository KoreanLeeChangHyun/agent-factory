"""The VSIX file list (vsce ls, no build): it ships what package.json points at and nothing development-only."""
import json
import os
import shutil
import subprocess
import unittest

from package_fixture import ROOT

EXTENSION = ROOT / "extension"
VSCE = EXTENSION / "node_modules/@vscode/vsce/vsce"
FORBIDDEN_PREFIXES = ("src/", "tests/", "scripts/", "node_modules/", "desktop-bot/", "static/images/companion/",
                      ".vscode/", "dist/extension.js.map")


@unittest.skipUnless(shutil.which("node") and VSCE.exists(), "node and the extension's vsce are needed")
class ExtensionPackageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        env = {key: value for key, value in os.environ.items() if not key.startswith("AGENT_FACTORY_")}
        listed = subprocess.run(["node", "--require", "./scripts/node-file-polyfill.cjs", str(VSCE), "ls"],
                                cwd=EXTENSION, env=env, capture_output=True, text=True, timeout=120, check=True)
        cls.files = {line.strip() for line in listed.stdout.splitlines() if line.strip()}
        cls.manifest = json.loads((EXTENSION / "package.json").read_text())

    def test_entry_point_icon_and_localizations_are_shipped(self):
        required = {self.manifest["main"].removeprefix("./"), "package.json", "package.nls.json"}
        if icon := self.manifest.get("icon"):
            required.add(icon)
        self.assertEqual(sorted(required - self.files), [])
        self.assertTrue(any(name.startswith("templates/") for name in self.files))

    def test_every_contributed_file_reference_is_shipped(self):
        references = set()

        def collect(value):
            if isinstance(value, dict):
                for item in value.values():
                    collect(item)
            elif isinstance(value, list):
                for item in value:
                    collect(item)
            elif isinstance(value, str) and value.startswith(("static/", "./static/", "templates/", "./templates/")):
                references.add(value.removeprefix("./"))

        collect(self.manifest.get("contributes", {}))
        self.assertEqual(sorted(references - self.files), [])

    def test_no_development_or_local_only_files_are_shipped(self):
        shipped = sorted(name for name in self.files if name.startswith(FORBIDDEN_PREFIXES))
        self.assertEqual(shipped, [])

    def test_shipped_files_exist(self):
        missing = sorted(name for name in self.files if not (EXTENSION / name).is_file())
        self.assertEqual(missing, [])
