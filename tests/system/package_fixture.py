"""Generated packages exercised through public CLIs in disposable consumer homes."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PORT = ROOT / "plugin/distribution/port.py"
BUILD = "20260101000000"


class PackageFixture(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="af-package-test-")
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.consumer = self.base / "consumer project"
        self.consumer.mkdir()
        self.home = self.base / "runtime-home"
        self.packages = self.base / "packages"
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith("AGENT_FACTORY_") and key not in {"PYTHONPATH", "PYTHONHOME"}}
        self.env.update(AGENT_FACTORY_HOME=str(self.home), PYTHONDONTWRITEBYTECODE="1")

    def command(self, *argv, success=True):
        result = subprocess.run([sys.executable, *map(str, argv)], cwd=self.consumer,
                                env=self.env, stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=60, check=False)
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def generate(self, host="codex", build=BUILD):
        target = self.packages / host
        self.command(PORT, "--host", host, "--out", target, "--build", build)
        return target

    def cli(self, package, action, *, success=True):
        return self.command(package / "scripts/exec.py", action,
                            "--project-root", self.consumer, success=success)

    def initialize(self, package):
        return json.loads(self.cli(package, "init").stdout)

    def snapshot(self):
        return {str(path.relative_to(self.home)): path.read_bytes()
                for path in self.home.rglob("*") if path.is_file()}
