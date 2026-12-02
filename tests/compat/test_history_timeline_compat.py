"""Cross-component check of the conversation history the timeline reads (refactoring unit E4).

The extension's timeline no longer reads run files: the plugin's `history` screen snapshot carries each finished run's
request, result, interview questions and generated images. This runs the extension's own code (TypeScript through
its test loader) on the plugin's files:
- the timeline module turns the plugin's pinned history example into messages;
- the plugin's image rules (runtime/screen/images.py) give the images the extension's own reader
  (generated-images.ts, still used for live runs until unit E3) gives for the same provider events;
- the extension names a conversation page file with the plugin's page key, so it can read it without asking.
"""
from __future__ import annotations

import base64
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
EXTENSION = ROOT / "extension"
EXAMPLE = ROOT / "plugin" / "tests" / "contracts" / "screen_examples" / "history.json"
sys.path.insert(0, str(ROOT / "plugin" / "runtime"))
from screen import images  # noqa: E402

pytestmark = pytest.mark.skipif(shutil.which("node") is None or not (EXTENSION / "node_modules").is_dir(),
                                reason="node and the extension's dependencies are needed")

PNG = bytes([137, 80, 78, 71, 13, 10, 26, 10]) + bytes(16)
JPEG = b"\xff\xd8\xff" + bytes(16)


def node(script: str, *args: str) -> object:
    loader = (EXTENSION / "tests" / "support" / "import-typescript.mjs").as_uri()
    source = f"import {{ importTypeScript }} from {json.dumps(loader)};\n{script}"
    completed = subprocess.run(["node", "--input-type=module", "-e", source, *args], cwd=EXTENSION,
                               capture_output=True, text=True, check=False, timeout=120)
    assert completed.returncode == 0, completed.stderr
    return json.loads(completed.stdout)


def test_the_timeline_reads_the_plugin_history_example():
    page = node("""
const { historyPage, savedConversations } = await importTypeScript("src/modules/timeline/index.ts");
const snapshot = JSON.parse((await import("node:fs")).readFileSync(process.argv[1], "utf8"));
const page = historyPage(snapshot);
console.log(JSON.stringify({ page, conversations: savedConversations(snapshot) }));
""", str(EXAMPLE))
    example = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    entry = example["entries"][0]
    messages = page["page"]["messages"]
    assert [message["id"] for message in messages] == [f"history-user-{entry['runId']}",
                                                       f"history-interview-{entry['runId']}-{entry['interviewQuestions'][0]['line']}",
                                                       f"history-assistant-{entry['runId']}"]
    assert messages[0]["text"] == entry["request"]
    assert messages[1]["question"]["id"] == entry["interviewQuestions"][0]["question"]["id"]
    assert messages[2]["text"] == entry["result"]
    assert messages[2]["images"] == [{key: image[key] for key in ("id", "phase", "src", "digest")} for image in entry["images"]]
    assert page["conversations"] == example["conversations"]


def test_plugin_and_extension_read_generated_images_alike(tmp_path):
    project, run = tmp_path / "project", tmp_path / "run"
    project.mkdir()
    run.mkdir()
    (project / "saved.png").write_bytes(PNG)
    (tmp_path / "outside.png").write_bytes(PNG)
    item = lambda **fields: {"type": "item.completed", "item": {"id": "image", "type": "imageGeneration", **fields}}  # noqa: E731
    events = [
        item(result=base64.b64encode(PNG).decode()),
        item(result="data:image/jpeg;base64," + base64.b64encode(JPEG).decode()),
        item(result=base64.b64encode(PNG).decode().rstrip("=")),
        item(result="not base64!"),
        item(savedPath="saved.png"),
        item(savedPath=(tmp_path / "outside.png").as_uri()),
        item(savedPath="missing.png"),
        item(status="failed", result=base64.b64encode(PNG).decode()),
        {"type": "item.started", "item": {"id": "image", "type": "image_generation_call"}},
        {"type": "item.completed", "item": {"id": "tool", "type": "mcp_tool_call", "server": "agent-factory", "tool": "imagegen",
                                            "result": {"content": [{"type": "image", "data": base64.b64encode(JPEG).decode()},
                                                                   {"type": "image", "data": "%%"}]}}},
        {"type": "item.completed", "item": {"id": "read", "type": "mcp_tool_call", "tool": "read_image", "result": "x"}},
        {"type": "turn.completed"},
    ]
    extension = node("""
const { generatedImages } = await importTypeScript("src/infrastructure/agent-factory/runtime/generated-images.ts");
const [events, project, resultPath] = [JSON.parse(process.argv[1]), process.argv[2], process.argv[3]];
const found = [];
for (const event of events) found.push(await generatedImages(event, project, resultPath));
console.log(JSON.stringify(found));
""", json.dumps(events), str(project), str(run / "result.md"))
    plugin = [images.from_event(event, project, run) for event in events]
    assert plugin == extension


def test_the_extension_finds_the_plugin_page_files():
    # The extension reads a conversation page under the agent's history basis without asking the plugin (unit E4): it
    # names the file with the plugin's page key.
    from contracts import screen as contract
    requests = [("current", None, 50), ("current", None, None), ("none", "run-20261201T090000000000Z-aaaaaaaa", 50),
                ("conversation-old", "run-x", 100)]
    keys = node("""
const { pageKey } = await importTypeScript("src/infrastructure/agent-factory/screen/screen-client.ts");
const requests = JSON.parse(process.argv[1]);
console.log(JSON.stringify(requests.map(([conversation, before, limit]) =>
  pageKey({ conversation, ...(before ? { before } : {}), ...(limit === null ? {} : { limit }) }))));
""", json.dumps(requests))
    assert keys == [contract.page_key(*request) for request in requests]
