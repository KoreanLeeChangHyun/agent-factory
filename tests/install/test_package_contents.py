"""What each generated host package ships: reproducible, self-consistent and free of development files."""
import json
import py_compile
import tempfile
from pathlib import Path

from package_fixture import BUILD, PLUGIN, PORT, PackageFixture

METADATA = json.loads((PLUGIN / "distribution/package.json").read_text())
DEVELOPMENT_PARTS = {"tests", "__pycache__", ".git", ".github", "node_modules", ".pytest_cache", ".ruff_cache"}


def tree(root: Path) -> dict[str, bytes]:
    return {str(path.relative_to(root)): path.read_bytes() for path in sorted(root.rglob("*")) if path.is_file()}


class PackageContentsTests(PackageFixture):
    def test_generation_is_reproducible_and_passes_its_own_check(self):
        for host in METADATA["hosts"]:
            with self.subTest(host=host):
                first = self.generate(host, name=f"{host}-first")
                second = self.generate(host, name=f"{host}-second")
                self.assertEqual(tree(first), tree(second), "same source and build must give identical packages")
                self.command(PORT, "--host", host, "--out", first, "--build", BUILD, "--check")

    def test_packages_ship_no_development_files_and_every_script_compiles(self):
        for host in METADATA["hosts"]:
            with self.subTest(host=host):
                package = self.generate(host)
                files = list(tree(package))
                shipped = [name for name in files if DEVELOPMENT_PARTS & set(Path(name).parts) or name.endswith(".pyc")]
                self.assertEqual(shipped, [])
                scripts = sorted((package / "scripts").glob("*.py"))
                self.assertTrue(scripts)
                with tempfile.TemporaryDirectory() as compiled:
                    for script in [*scripts, *sorted((package / "runtime").rglob("*.py"))]:
                        py_compile.compile(str(script), cfile=str(Path(compiled) / "x.pyc"), doraise=True)

    def test_manifest_versions_follow_the_source_version(self):
        version = METADATA["version"]
        for host, settings in METADATA["hosts"].items():
            with self.subTest(host=host):
                package = self.generate(host)
                manifests = [path for path in package.glob(".*-plugin/plugin.json")] + \
                            [path for path in package.glob("plugin.json")]
                self.assertTrue(manifests, f"{host} package has no plugin manifest")
                expected = settings["version"].format(version=version, build=BUILD)
                for manifest in manifests:
                    self.assertEqual(json.loads(manifest.read_text())["version"], expected, manifest.name)

    def test_every_packaged_cli_answers_help_offline(self):
        package = self.generate("codex")
        for script in sorted((package / "scripts").glob("*.py")):
            with self.subTest(script=script.name):
                result = self.command(script, "--help", success=None, timeout=30)
                self.assertNotIn("Traceback", result.stderr, result.stderr[-800:])
                self.assertIn(result.returncode, (0, 2), result.stdout[-400:] + result.stderr[-400:])
