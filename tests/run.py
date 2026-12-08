#!/usr/bin/env python3
"""Run every Agent Factory test suite in parallel and print one result table.

Repository tests stay in their repositories (plugin/tests, extension/tests); this workspace folder holds only the
cross-component tests (decision 2026-11-12). The runner starts every selected suite at once, each with its own
internal parallelism, and runs suites that share a single resource (the sandbox debug bridge) one after another.

    python3 tests/run.py                      # quick tier: repository checks + offline chaos/compat/install
    python3 tests/run.py --tier full          # + browser fixtures and sandbox end-to-end scenarios
    python3 tests/run.py --only plugin/pytest extension/unit
    python3 tests/run.py --kind static        # one test kind across repositories
    python3 tests/run.py --only system/chaos system/compat system/install
    python3 tests/run.py --serial             # one suite at a time (for timing comparisons)
    python3 tests/run.py --list

Exit code 0 when no selected suite failed (skipped suites are listed with their reason), 1 otherwise. Logs of failed
suites stay in a system temp directory whose path is printed; nothing is written inside the workspace.

The offline system suites generate packages in disposable consumer homes and drive them with fake providers (no
model is contacted): install checks every host package and the VSIX file list, compat upgrades records written by
the newest release tags, and chaos injects provider hangs, killed workers, damaged records and failed writes.
They do not install into real provider registries or claim historical-version migration coverage.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugin"
EXTENSION = ROOT / "extension"
TIERS = ("quick", "full", "long")
CPUS = os.cpu_count() or 4
BRIDGE_CANDIDATES = [
    Path.home() / ".vscode-server/data/User/globalStorage/agent-factory.agent-factory-main-chat/debug-bridge",
    Path.home() / ".config/Code/User/globalStorage/agent-factory.agent-factory-main-chat/debug-bridge",
]


def repository_env() -> dict[str, str]:
    """The Main chat exports AGENT_FACTORY_* settings; repository tests must not inherit them."""
    return {key: value for key, value in os.environ.items() if not key.startswith("AGENT_FACTORY_")}


def count(pattern: str, text: str) -> int | None:
    found = re.findall(pattern, text, re.MULTILINE)
    return int(found[-1]) if found else None


def pytest_counts(text: str) -> dict[str, int]:
    """Expected failures (`xfail(strict=True)`, known defects pinned by refactoring phase 1) are counted, not hidden."""
    for line in reversed(text.splitlines()):
        summary = re.sub(r"\x1b\[[\d;]*m", "", line).strip(" =")
        totals, _, duration = summary.rpartition(" in ")
        if (re.fullmatch(r"\d+(?:\.\d+)?s(?: \((?:\d+ days?, )?\d+:\d+:\d+\))?", duration)
                and re.fullmatch(r"(?:\d+ [\w -]+(?:, \d+ [\w -]+)*|no tests ran)", totals)):
            return {name: int(number) for number, name in re.findall(
                r"(\d+) (passed|failed|skipped|xfailed|xpassed|deselected|errors?)\b", totals)}
    return {}


def node_test_counts(text: str) -> dict[str, int]:
    """Node's TODO count is the extension's expected failures (tests/support/expected-failure.mjs)."""
    totals = dict(re.findall(r"^[#ℹ] (pass|fail|skipped|cancelled|todo) (\d+)$", text, re.MULTILINE))
    counts = {name: int(totals[name]) for name in ("pass", "fail", "skipped", "cancelled", "todo") if name in totals}
    if "todo" in counts:
        counts["xfailed"] = counts.pop("todo")
    return counts


def eslint_counts(text: str) -> dict[str, int]:
    errors = count(r"✖ \d+ problems? \((\d+) errors?", text)
    return {"errors": errors or 0}


def ruff_counts(text: str) -> dict[str, int]:
    return {"errors": count(r"^Found (\d+) errors?", text) or 0}


def browser_counts(text: str) -> dict[str, int]:
    match = re.search(r"^(\d+)/(\d+) passed", text, re.MULTILINE)
    new = count(r"^new failures (\d+)", text)
    counts = {"pass": int(match.group(1)), "total": int(match.group(2))} if match else {}
    if new is not None:
        counts["new failures"] = new
    return counts


def scenario_counts(text: str) -> dict[str, int]:
    """The run's closing summary lists each scenario once, unindented (per-scenario lines are indented)."""
    return {name: len(re.findall(rf"^{word} \S", text, re.MULTILINE))
            for name, word in (("pass", "PASS"), ("fail", "FAIL"), ("interrupted", "INTERRUPTED"))}


def bridge_skip() -> str | None:
    """The end-to-end scenarios drive the sandbox development host through its debug bridge."""
    for path in BRIDGE_CANDIDATES:
        try:
            state = json.loads((path / "bridge.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        beat = datetime.fromisoformat(state.get("heartbeatAt", "").replace("Z", "+00:00"))
        if (datetime.now(timezone.utc) - beat).total_seconds() < 120:
            return None
        return f"sandbox development host not running (bridge heartbeat {state.get('heartbeatAt')})"
    return "no sandbox development host bridge; start it with F5 (Run Main Chat Extension)"


def tool_skip(*names: str) -> Callable[[], str | None]:
    def check() -> str | None:
        missing = [name for name in names if shutil.which(name) is None]
        return f"missing tool: {', '.join(missing)}" if missing else None
    return check


@dataclass
class Suite:
    name: str
    kind: str
    tiers: tuple[str, ...]
    cwd: Path
    argv: list[str]
    counts: Callable[[str], dict[str, int]]
    exclusive: str | None = None
    isolated_env: bool = True
    env: dict[str, str] = field(default_factory=dict)
    skip: Callable[[], str | None] | None = None


def suites(workers: int) -> list[Suite]:
    uv = ["uv", "run", "--no-project"]
    return [
        Suite("plugin/pytest", "unit·contract·integration", TIERS, PLUGIN,
              [*uv, "--with-requirements", "requirements.txt", "python", "-m", "pytest", "tests", "-q",
               "-p", "no:cacheprovider", "-n", str(workers)], pytest_counts, skip=tool_skip("uv")),
        Suite("plugin/ruff", "static", TIERS, PLUGIN,
              [*uv, "--with", "ruff>=0.16,<0.17", "ruff", "check", "--no-cache"], ruff_counts, skip=tool_skip("uv")),
        Suite("extension/unit", "unit·contract·integration", TIERS, EXTENSION,
              ["node", "scripts/test.mjs", "--all"], node_test_counts, env={"TEST_WORKERS": str(workers)},
              skip=tool_skip("node")),
        Suite("extension/typecheck", "static", TIERS, EXTENSION,
              ["node", "node_modules/typescript/bin/tsc", "--noEmit"], lambda _: {}, skip=tool_skip("node")),
        Suite("extension/lint", "static", TIERS, EXTENSION,
              ["node", "node_modules/eslint/bin/eslint.js", "src", "static/js", "scripts", "tests", "desktop-bot"],
              eslint_counts, skip=tool_skip("node")),
        Suite("extension/static", "static", TIERS, EXTENSION,
              ["node", "scripts/check-static.mjs"], lambda _: {}, skip=tool_skip("node")),
        # Module boundaries, cycles, file-size ceilings and duplicated status sets against the recorded baseline.
        Suite("extension/boundaries", "static", TIERS, EXTENSION,
              ["node", "scripts/check-boundaries.mjs"], lambda _: {}, skip=tool_skip("node")),
        Suite("extension/browser", "rendering", ("full", "long"), EXTENSION,
              ["node", "scripts/check-browser.mjs", "--strict", "--jobs", str(max(2, workers // 2))], browser_counts,
              skip=tool_skip("node")),
        Suite("system/scenarios", "system e2e", ("full", "long"), ROOT,
              ["node", "tests/system/debug-scenario.mjs", "run", "all"], scenario_counts,
              exclusive="debug-bridge", isolated_env=False, skip=bridge_skip),
        # Cross-component Python tests: one pytest-xdist worker per test, so slow fault scenarios overlap.
        *[Suite(f"system/{kind}", kind, TIERS, ROOT,
                # The plugin's requirements are what the installed runtime's managed environment provides.
                [*uv, "--with-requirements", "plugin/requirements.txt", "--with", "pytest", "--with", "pytest-xdist",
                 "python", "-m", "pytest", f"tests/{kind}", "-q",
                 "-p", "no:cacheprovider", "-n", str(min(workers, 8)), "--dist=load"],
                pytest_counts, env={"PYTHONPATH": str(ROOT / "tests/system"), "PYTHONDONTWRITEBYTECODE": "1"},
                skip=tool_skip("uv"))
          for kind in ("chaos", "compat", "install")],
    ]


@dataclass
class Outcome:
    suite: Suite
    status: str  # passed | failed | skipped
    seconds: float = 0.0
    counts: dict[str, int] = field(default_factory=dict)
    detail: str = ""
    log: Path | None = None


class Runner:
    def __init__(self, logs: Path):
        self.logs = logs
        self.lock = threading.Lock()
        self.processes: set[subprocess.Popen] = set()
        self.stopping = False

    def run(self, suite: Suite) -> Outcome:
        if self.stopping:
            return Outcome(suite, "skipped", detail="interrupted")
        if suite.skip and (reason := suite.skip()):
            self.say(f"skip  {suite.name}: {reason}")
            return Outcome(suite, "skipped", detail=reason)
        env = repository_env() if suite.isolated_env else dict(os.environ)
        env.update(suite.env)
        log = self.logs / f"{suite.name.replace('/', '-')}.log"
        self.say(f"start {suite.name}")
        started = time.monotonic()
        with log.open("w", encoding="utf-8") as handle:
            try:
                process = subprocess.Popen(suite.argv, cwd=suite.cwd, env=env, stdout=handle, stderr=subprocess.STDOUT,
                                           stdin=subprocess.DEVNULL, start_new_session=True)
            except OSError as error:
                return Outcome(suite, "failed", detail=str(error), log=log)
            with self.lock:
                self.processes.add(process)
            code = process.wait()
            with self.lock:
                self.processes.discard(process)
        seconds = time.monotonic() - started
        text = log.read_text(encoding="utf-8", errors="replace")
        status = "passed" if code == 0 else "failed"
        detail = "" if code == 0 else f"exit {code}: " + last_lines(text)
        self.say(f"{'done ' if code == 0 else 'FAIL '} {suite.name} ({seconds:.0f}s)")
        return Outcome(suite, status, seconds, suite.counts(text), detail, log)

    def run_lane(self, lane: list[Suite]) -> list[Outcome]:
        return [self.run(suite) for suite in lane]

    def stop(self) -> None:
        self.stopping = True
        with self.lock:
            for process in self.processes:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass

    def say(self, text: str) -> None:
        with self.lock:
            print(text, flush=True)


def last_lines(text: str, limit: int = 3) -> str:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    failing = [line for line in lines if re.match(r"(FAILED|ERROR|FAIL|not ok|✖|error)", line)]
    return " | ".join((failing or lines)[-limit:])[:400]


def lanes(selected: list[Suite], serial: bool) -> list[list[Suite]]:
    """Suites sharing one resource run in one lane; every other suite gets its own lane."""
    if serial:
        return [selected]
    grouped: dict[str, list[Suite]] = {}
    result: list[list[Suite]] = []
    for suite in selected:
        if suite.exclusive:
            if suite.exclusive not in grouped:
                grouped[suite.exclusive] = []
                result.append(grouped[suite.exclusive])
            grouped[suite.exclusive].append(suite)
        else:
            result.append([suite])
    return result


def table(outcomes: list[Outcome]) -> str:
    rows = [("suite", "kind", "result", "counts", "time")]
    for outcome in outcomes:
        counts = ", ".join(f"{key} {value}" for key, value in outcome.counts.items())
        rows.append((outcome.suite.name, outcome.suite.kind, outcome.status, counts or "-",
                     f"{outcome.seconds:.0f}s" if outcome.status != "skipped" else "-"))
    widths = [max(len(row[index]) for row in rows) for index in range(len(rows[0]))]
    lines = ["  ".join(cell.ljust(width) for cell, width in zip(row, widths, strict=True)).rstrip() for row in rows]
    lines.insert(1, "  ".join("-" * width for width in widths))
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--tier", choices=TIERS, default="quick")
    parser.add_argument("--only", nargs="+", metavar="SUITE", help="run these suites regardless of tier")
    parser.add_argument("--kind", nargs="+", help="run the suites of these kinds within the tier")
    parser.add_argument("--serial", action="store_true", help="run one suite at a time")
    parser.add_argument("--workers", type=int, default=0, help="workers inside each suite (default: CPUs)")
    parser.add_argument("--json", type=Path, help="also write the outcomes as JSON to this new file")
    parser.add_argument("--list", action="store_true")
    args = parser.parse_args()

    workers = args.workers or CPUS
    catalog = suites(workers)
    if args.list:
        for suite in catalog:
            print(f"{suite.name:22} {suite.kind:28} tiers {','.join(suite.tiers)}"
                  + (f"  exclusive:{suite.exclusive}" if suite.exclusive else ""))
        return 0
    if args.only:
        unknown = sorted(set(args.only) - {suite.name for suite in catalog})
        if unknown:
            parser.error(f"unknown suite: {', '.join(unknown)} (see --list)")
        selected = [suite for suite in catalog if suite.name in args.only]
    else:
        selected = [suite for suite in catalog if args.tier in suite.tiers
                    and (not args.kind or any(kind in suite.kind for kind in args.kind))]
    if not selected:
        parser.error("no suite selected")
    if args.json and args.json.exists():
        parser.error(f"{args.json} already exists")

    logs = Path(tempfile.mkdtemp(prefix="af-tests-"))
    runner = Runner(logs)
    plan = lanes(selected, args.serial)
    mode = "serial" if args.serial else f"{len(plan)} parallel lanes"
    print(f"{len(selected)} suites, {mode}, {workers} workers per suite", flush=True)
    started = time.monotonic()
    previous = signal.signal(signal.SIGINT, lambda *_: runner.stop())
    try:
        with ThreadPoolExecutor(max_workers=len(plan)) as pool:
            results = [outcome for lane in pool.map(runner.run_lane, plan) for outcome in lane]
    finally:
        signal.signal(signal.SIGINT, previous)
    elapsed = time.monotonic() - started
    order = {suite.name: index for index, suite in enumerate(selected)}
    results.sort(key=lambda outcome: order[outcome.suite.name])

    print("\n" + table(results))
    failed = [outcome for outcome in results if outcome.status == "failed"]
    summed = sum(outcome.seconds for outcome in results)
    print(f"\nwall {elapsed:.0f}s (sum of suites {summed:.0f}s) · "
          f"{sum(o.status == 'passed' for o in results)} passed, {len(failed)} failed, "
          f"{sum(o.status == 'skipped' for o in results)} skipped")
    for outcome in failed:
        print(f"FAILED {outcome.suite.name}: {outcome.detail}\n  log {outcome.log}")
    for outcome in results:
        if outcome.status == "skipped":
            print(f"SKIPPED {outcome.suite.name}: {outcome.detail}")
    if args.json:
        args.json.write_text(json.dumps({
            "finishedAt": datetime.now(timezone.utc).isoformat(), "wallSeconds": round(elapsed, 1),
            "serial": args.serial, "workers": workers,
            "suites": [{"name": o.suite.name, "kind": o.suite.kind, "status": o.status, "seconds": round(o.seconds, 1),
                        "counts": o.counts, "detail": o.detail} for o in results],
        }, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    for outcome in results:
        if outcome.status != "failed" and outcome.log and outcome.log.exists():
            outcome.log.unlink()
    if not failed:
        shutil.rmtree(logs, ignore_errors=True)
    print("Code checks are auxiliary; functional E2E and visual review need the system suites and observation.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
