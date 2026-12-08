"""Generated packages exercised through public CLIs in disposable consumer homes."""
from __future__ import annotations

import contextlib
import io
import json
import os
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from itertools import islice
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / "plugin"
PORT = PLUGIN / "distribution/port.py"
BUILD = "20260101000000"
TERMINAL = {"completed", "failed", "cancelled", "needs-human-decision"}
# Fake provider executables. Each receives the real CLI arguments; none contacts a model.
FAIL_PROVIDER = '#!/bin/sh\necho "fake provider: unavailable" >&2\nexit 3\n'
STALL_AFTER_PROBE = '#!/bin/sh\ncase "$2" in generate-json-schema) exit 1;; esac\nexec sleep 300\n'
HANG_PROVIDER = "#!/bin/sh\nexec sleep 300\n"


class PackageFixture(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="af-package-test-")
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        # Registered after the directory cleanup, so it runs first: no test process outlives its files.
        self.addCleanup(self.stop_processes)
        self.consumer = self.base / "consumer project"
        self.consumer.mkdir()
        self.home = self.base / "runtime-home"
        self.packages = self.base / "packages"
        user_home = self.base / "user-home"
        user_home.mkdir()
        scratch = self.base / "tmp"
        scratch.mkdir()
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith("AGENT_FACTORY_")
                    and key not in {"PYTHONPATH", "PYTHONHOME", "CODEX_HOME", "CODEX_THREAD_ID"}}
        # HOME and TMPDIR too: provider configuration, caches and probe scratch stay inside the disposable tree.
        self.env.update(AGENT_FACTORY_HOME=str(self.home), HOME=str(user_home), TMPDIR=str(scratch),
                        PYTHONDONTWRITEBYTECODE="1")

    def command(self, *argv, success=True, timeout=60):
        process = subprocess.Popen([sys.executable, *map(str, argv)], cwd=self.consumer, env=self.env,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, start_new_session=True)
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            # The whole session: a hung command's own children (provider probes) must not outlive the test.
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            stdout, _ = process.communicate()
            self.fail(f"{Path(str(argv[0])).name} {argv[1] if len(argv) > 1 else ''} did not return within "
                      f"{timeout}s; output so far: {stdout[-400:]!r}")
        result = subprocess.CompletedProcess(process.args, process.returncode, stdout, stderr)
        if success is True:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        elif success is False:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def generate(self, host="codex", build=BUILD, port=PORT, name=None):
        target = self.packages / (name or host)
        self.command(port, "--host", host, "--out", target, "--build", build)
        return target

    def cli(self, package, action, *args, success=True, timeout=60):
        return self.command(package / "scripts/exec.py", action, *args, "--project-root", self.consumer,
                            success=success, timeout=timeout)

    def json_cli(self, package, action, *args, timeout=60):
        return json.loads(self.cli(package, action, *args, timeout=timeout).stdout)

    def initialize(self, package):
        return json.loads(self.cli(package, "init").stdout)

    def snapshot(self, root=None):
        root = root or self.home
        return {str(path.relative_to(root)): path.read_bytes() for path in root.rglob("*") if path.is_file()}

    # Runs against fake providers ---------------------------------------------------------------------------------

    def provider(self, name, script):
        path = self.base / name
        path.write_text(script)
        path.chmod(0o755)
        return path

    def submit(self, package, agent, codex, *, start_timeout=3, timeout=60):
        """Accepts one Main run on a fake Codex executable with an explicit read-only policy."""
        return self.json_cli(package, "submit", "--agent", agent, "--role", "main", "--message", "fixture request",
                             "--provider", "codex", "--codex", codex, "--max-attempts", "1",
                             "--start-timeout", start_timeout, "--sandbox", "read-only",
                             "--approval-policy", "never", "--no-network-access", timeout=timeout)

    def send(self, package, agent, codex, *, timeout=60):
        """A follow-up turn for an existing agent."""
        return self.json_cli(package, "send", "--agent", agent, "--message", "fixture follow-up", "--codex", codex,
                             timeout=timeout)

    def run_status(self, package, agent, run_id):
        return self.json_cli(package, "status", "--agent", agent, "--run-id", run_id)["run"]["status"]

    def wait_terminal(self, package, agent, run_id, limit=60):
        deadline = time.monotonic() + limit
        while True:
            status = self.run_status(package, agent, run_id)
            if status in TERMINAL:
                return status
            if time.monotonic() > deadline:
                self.fail(f"{agent}/{run_id} still {status!r} after {limit}s")
            time.sleep(0.5)

    def processes(self):
        """Live processes started from this test's disposable tree (workers, fake providers)."""
        found = {}
        marker = str(self.base).encode()
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit() or int(entry.name) == os.getpid():
                continue
            try:
                command = (entry / "cmdline").read_bytes()
                directory = os.readlink(entry / "cwd").encode()
            except OSError:
                continue
            # By command line, or by working directory for processes that exec'd into a plain command.
            if marker in command or directory.startswith(marker):
                found[int(entry.name)] = command.replace(b"\0", b" ").decode(errors="replace")
        return found

    def stop_processes(self):
        for pid in self.processes():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def release_tags(count=3):
    """The newest release tags whose tree can generate packages, newest last."""
    tags = subprocess.run(["git", "-C", str(PLUGIN), "tag", "--list", "v*", "--sort=version:refname"],
                          capture_output=True, text=True, check=True).stdout.split()
    usable = (tag for tag in reversed(tags) if subprocess.run(
        ["git", "-C", str(PLUGIN), "cat-file", "-e", f"{tag}:distribution/port.py"],
        capture_output=True, check=False).returncode == 0)
    return list(islice(usable, count))[::-1]


def extract_tag(tag, target: Path) -> Path:
    """The plugin source tree of a release tag, read from Git without touching the checkout."""
    archive = subprocess.run(["git", "-C", str(PLUGIN), "archive", "--format=tar", tag],
                             capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as bundle:
        if sys.version_info >= (3, 12):
            bundle.extractall(target, filter="data")
        else:
            bundle.extractall(target)
    return target
