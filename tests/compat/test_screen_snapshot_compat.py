"""Cross-component check of the screen snapshot contract (refactoring unit P8).

The plugin's contract test writes and pins the example files in plugin/tests/contracts/screen_examples/; the
extension reads the same files. Until the extension's snapshot reader exists (unit E3), `read_snapshot` below is
the reading rule the boundary design gives the extension ("화면 스냅숏 계약": versions, staleness, no connection),
and E3 replaces it with the extension's own reader module run on these files.
"""
from __future__ import annotations

import copy
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
EXAMPLES = ROOT / "plugin" / "tests" / "contracts" / "screen_examples"
sys.path.insert(0, str(ROOT / "plugin" / "runtime"))
from contracts import screen as contract  # noqa: E402

KINDS = ("agent", "events", "history", "project", "catalog")


def load(kind: str):
    if kind == "events":
        return [json.loads(line) for line in (EXAMPLES / "events.jsonl").read_text(encoding="utf-8").splitlines()]
    return json.loads((EXAMPLES / f"{kind}.json").read_text(encoding="utf-8"))


def read_snapshot(document, now: datetime) -> dict:
    """What a screen does with one snapshot: draw it, draw it marked stale, or refuse it (mismatch, offline)."""
    if document is None:
        return {"state": "offline", "draw": False, "changesAllowed": False, "reason": "offline"}
    head = document[0] if isinstance(document, list) else document
    if contract.compatibility(head) == "unsupported":
        return {"state": "version-mismatch", "draw": False, "changesAllowed": False, "reason": "version"}
    until = head.get("freshUntil")
    stale = until is not None and now > datetime.fromisoformat(until.replace("Z", "+00:00"))
    return {"state": "stale" if stale else "current", "draw": True, "changesAllowed": True,
            "lastUpdated": head["generatedAt"]}


def test_example_files_exist_for_every_kind_the_contract_names():
    assert tuple(contract.KINDS) == KINDS
    assert sorted(path.name for path in EXAMPLES.iterdir()) == sorted(
        "events.jsonl" if kind == "events" else f"{kind}.json" for kind in KINDS)


@pytest.mark.parametrize("kind", KINDS)
def test_each_example_is_drawn_with_its_header(kind):
    document = load(kind)
    head = document[0] if kind == "events" else document
    assert contract.validate(head) == []
    for name in contract.HEADER:
        assert name in head
    generated = datetime.fromisoformat(head["generatedAt"].replace("Z", "+00:00"))
    assert read_snapshot(document, generated)["state"] == "current"


@pytest.mark.parametrize("kind", ("agent", "project", "catalog"))
def test_a_snapshot_past_fresh_until_keeps_its_content_and_shows_its_time(kind):
    document = load(kind)
    assert document["freshUntil"] is not None
    later = datetime.fromisoformat(document["freshUntil"].replace("Z", "+00:00")) + timedelta(seconds=1)
    assert read_snapshot(document, later) == {"state": "stale", "draw": True, "changesAllowed": True,
                                              "lastUpdated": document["generatedAt"]}


@pytest.mark.parametrize("kind", KINDS)
def test_an_unknown_version_is_not_drawn_and_blocks_changes(kind):
    document = copy.deepcopy(load(kind))
    head = document[0] if kind == "events" else document
    head["schemaVersion"] = contract.SCHEMA_VERSIONS[kind] + 1
    assert read_snapshot(document, datetime.now(timezone.utc))["state"] == "version-mismatch"
    head["schemaVersion"] = contract.SCHEMA_VERSIONS[kind] - 1
    expected = "current" if contract.SCHEMA_VERSIONS[kind] > 1 else "version-mismatch"
    state = read_snapshot(document, datetime.fromisoformat(head["generatedAt"].replace("Z", "+00:00")))["state"]
    assert state == expected


def test_a_missing_snapshot_is_shown_as_no_plugin_connection():
    assert read_snapshot(None, datetime.now(timezone.utc)) == {
        "state": "offline", "draw": False, "changesAllowed": False, "reason": "offline"}


def test_event_lines_follow_their_header_in_seq_order():
    lines = load("events")
    assert lines[0]["seq"] == 0
    for previous, line in zip(lines, lines[1:]):
        assert contract.validate_event(line, previous["seq"]) == []


def test_the_agent_example_points_at_the_events_example():
    agent, events = load("agent"), load("events")
    cursor = agent["eventCursor"]
    assert cursor["path"] == f"events/{events[0]['agentId']}/{events[0]['runId']}.jsonl"
    assert cursor["seq"] == events[-1]["seq"]
