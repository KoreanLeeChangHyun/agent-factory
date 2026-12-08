"""Pytest and Node summaries as consumed by the workspace test runner."""
from pathlib import Path
from runpy import run_path

import pytest

runner = run_path(str(Path(__file__).resolve().parents[1] / "run.py"))


@pytest.mark.parametrize(("summary", "expected"), [
    ("3 skipped", {"skipped": 3}),
    ("2 xfailed", {"xfailed": 2}),
    ("1 xpassed", {"xpassed": 1}),
    ("1 deselected", {"deselected": 1}),
    ("2 failed, 7 passed, 1 skipped, 3 errors", {"failed": 2, "passed": 7, "skipped": 1, "errors": 3}),
])
def test_pytest_counts_use_the_final_summary(summary, expected):
    log = f"captured output: 9 passed yesterday\n===== {summary} in 0.04s =====\n"
    assert runner["pytest_counts"](log) == expected


def test_pytest_output_without_a_summary_has_no_counts():
    assert runner["pytest_counts"]("test output: 9 passed yesterday\ncollection interrupted\n") == {}


def test_pytest_counts_read_a_colored_summary_from_a_long_run():
    log = "\x1b[32m2 passed\x1b[0m, 1 warning in 86402.01s (1 day, 0:00:02)\n"
    assert runner["pytest_counts"](log) == {"passed": 2}


@pytest.mark.parametrize("prefix", ["#", "ℹ"])
def test_node_counts_use_latest_reported_totals(prefix):
    lines = ["pass 1", "fail 3", "pass 10", "cancelled 4", "skipped 0", "todo 2"]
    log = "\n".join(f"{prefix} {line}" for line in lines) + f"\n  {prefix} fail 123\n"
    assert runner["node_test_counts"](log) == {"pass": 10, "fail": 3, "cancelled": 4, "skipped": 0, "xfailed": 2}
