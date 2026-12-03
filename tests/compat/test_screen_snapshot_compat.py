"""Cross-component check of the screen snapshot contract (refactoring units P8 and E3).

The plugin's contract test writes and pins the example files in plugin/tests/contracts/screen_examples/; the
extension reads the same files. For the kinds the extension reads (agent, events, history), the version rule is the
extension's own snapshot reader (extension/src/infrastructure/agent-factory/screen/screen-client.ts, unit E3), run
through its TypeScript test loader, and an events snapshot is read by that module's `events` reader. The kinds it does
not read yet (project, catalog, tasks) keep `read_snapshot`'s rule, the one the boundary design gives the extension
("화면 스냅숏 계약": versions, staleness, no connection).
"""
from __future__ import annotations

import copy
import json
import shutil
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
EXAMPLES = ROOT / "plugin" / "tests" / "contracts" / "screen_examples"
sys.path.insert(0, str(ROOT / "plugin" / "runtime"))
from contracts import screen as contract  # noqa: E402

KINDS = ("agent", "events", "history", "project", "catalog", "tasks")  # tasks: unit 30, 마무리 플러그인
EXTENSION = ROOT / "extension"
READ_BY_EXTENSION = ("agent", "events", "history")
needs_node = pytest.mark.skipif(shutil.which("node") is None or not (EXTENSION / "node_modules").is_dir(),
                                reason="node and the extension's dependencies are needed")
READER = """
import { importTypeScript } from %s;
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { ScreenClient, compatibility } = await importTypeScript("src/infrastructure/agent-factory/screen/screen-client.ts");
const document = JSON.parse(process.argv[1]);
const head = Array.isArray(document) ? document[0] : document;
const found = { compatibility: compatibility(head) };
if (head.kind === "events") {
  const root = await mkdtemp(join(tmpdir(), "af-screen-compat-"));
  try {
    const client = new ScreenClient({ root: async () => root, run: async () => ({ exitCode: 1, stdout: "", stderr: "offline" }) });
    found.missing = (await client.events(head.agentId, head.runId, 0)) === undefined;
    await mkdir(join(root, "events", head.agentId), { recursive: true });
    await writeFile(join(root, "events", head.agentId, head.runId + ".jsonl"), document.map(line => JSON.stringify(line) + "\\n").join(""));
    try { found.seqs = (await client.events(head.agentId, head.runId, 0)).events.map(event => event.seq); }
    catch (error) { found.refused = String(error.message); }
  } finally { await rm(root, { recursive: true, force: true }); }
}
console.log(JSON.stringify(found));
"""


def extension_read(document) -> dict:
    """What the extension's snapshot reader module makes of one snapshot (agent, events and history kinds)."""
    source = READER % json.dumps((EXTENSION / "tests" / "support" / "import-typescript.mjs").as_uri())
    completed = subprocess.run(["node", "--input-type=module", "-e", source, json.dumps(document)], cwd=EXTENSION,
                               capture_output=True, text=True, check=False, timeout=120)
    assert completed.returncode == 0, completed.stderr
    return json.loads(completed.stdout)


def load(kind: str):
    if kind == "events":
        return [json.loads(line) for line in (EXAMPLES / "events.jsonl").read_text(encoding="utf-8").splitlines()]
    return json.loads((EXAMPLES / f"{kind}.json").read_text(encoding="utf-8"))


def read_snapshot(document, now: datetime) -> dict:
    """What a screen does with one snapshot: draw it, draw it marked stale, or refuse it (mismatch, offline)."""
    if document is None:
        return {"state": "offline", "draw": False, "changesAllowed": False, "reason": "offline"}
    head = document[0] if isinstance(document, list) else document
    if head["kind"] in READ_BY_EXTENSION:
        found = extension_read(document)
        if found["compatibility"] == "unsupported" or "refused" in found:
            return {"state": "version-mismatch", "draw": False, "changesAllowed": False, "reason": "version"}
        if head["kind"] == "events":  # Every event line is read after its header, and none before the file exists.
            assert found["missing"] and found["seqs"] == [line["seq"] for line in document[1:]]
    elif contract.compatibility(head) == "unsupported":
        return {"state": "version-mismatch", "draw": False, "changesAllowed": False, "reason": "version"}
    until = head.get("freshUntil")
    stale = until is not None and now > datetime.fromisoformat(until.replace("Z", "+00:00"))
    return {"state": "stale" if stale else "current", "draw": True, "changesAllowed": True,
            "lastUpdated": head["generatedAt"]}


def test_example_files_exist_for_every_kind_the_contract_names():
    assert tuple(contract.KINDS) == KINDS
    assert sorted(path.name for path in EXAMPLES.iterdir()) == sorted(
        "events.jsonl" if kind == "events" else f"{kind}.json" for kind in KINDS)


@needs_node
@pytest.mark.parametrize("kind", KINDS)
def test_each_example_is_drawn_with_its_header(kind):
    document = load(kind)
    head = document[0] if kind == "events" else document
    assert contract.validate(head) == []
    for name in contract.HEADER:
        assert name in head
    generated = datetime.fromisoformat(head["generatedAt"].replace("Z", "+00:00"))
    assert read_snapshot(document, generated)["state"] == "current"


@needs_node
@pytest.mark.parametrize("kind", ("agent", "project", "catalog"))
def test_a_snapshot_past_fresh_until_keeps_its_content_and_shows_its_time(kind):
    document = load(kind)
    assert document["freshUntil"] is not None
    later = datetime.fromisoformat(document["freshUntil"].replace("Z", "+00:00")) + timedelta(seconds=1)
    assert read_snapshot(document, later) == {"state": "stale", "draw": True, "changesAllowed": True,
                                              "lastUpdated": document["generatedAt"]}


@needs_node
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
