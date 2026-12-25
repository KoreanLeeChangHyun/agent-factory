#!/usr/bin/env node
// Repeatable end-to-end scenarios on an owner chat of the development host (extension/scripts/debug-chat.mjs drives it). Each
// scenario sends its messages, then judges the outcome from real evidence only: the bridge results (routing, answers,
// delegated runs, the owner's reports), the chat's rendered timeline, the runtime's run records (states, the
// helpers' commands) and the sandbox project's Git state. Files a scenario asked helpers to create are removed
// afterwards unless --keep; nothing else in the sandbox is touched.
//
//   node tests/system/debug-scenario.mjs list
//   node tests/system/debug-scenario.mjs run all | extended | <name> [<name> ...] [--keep] [--chat 담당자] [--host ai|f5]
//     (--host picks the AI sandbox from extension/scripts/sandbox-host.mjs or the Human's F5 sandbox, as in debug-chat.mjs)
//
// The run holds <bridge>/lease.json, so send, clear and reload through debug-chat.mjs from other sessions wait until it
// ends; a restart from elsewhere (a window reload) still interrupts a scenario, which is then run once more.
// Exit code 0 when every check passed, 1 otherwise. The report is written to <bridge>/traces/scenario-<run>.json and a
// screenshot of the chat after each scenario beside it.
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectBridge } from "../../extension/scripts/debug-bridge-location.mjs";

const CHAT_CLI = fileURLToPath(new URL("../../extension/scripts/debug-chat.mjs", import.meta.url));
const hostIndex = process.argv.indexOf("--host");
const SELECTED = selectBridge({ host: hostIndex > 0 ? process.argv[hostIndex + 1] : undefined });
const BRIDGE = SELECTED.path;
// Every debug-chat.mjs call of this run uses the same bridge.
if (BRIDGE) process.env.AGENT_FACTORY_DEBUG_BRIDGE = BRIDGE;
const RUNTIME_HOME = process.env.AGENT_FACTORY_HOME || join(homedir(), ".agent-factory");
/** Where scenarios ask helpers to write; each file name carries the scenario run, so runs never collide. */
const OUTPUT_DIR = "docs/artifact/evidence";
/** Records the runtime itself keeps in the project (lessons); reported, never counted as a helper's change. */
const RUNTIME_OWNED = ["docs/lessons-learned/"];
const RAW_NOTIFICATION = /\[(Engine workflow result|Background workflow continuation)[^\]\n]*\]/;
const GUIDANCE = /(^|\n)\[(Orchestrator mode|End [^\]\n]+|Concurrent (?:conductor|owner) session[^\]\n]*|Managed submission preparation[^\]\n]*|Delegated agent [^\]\n]+|Main conversation routing observation|Background workflow status[^\]\n]*|Agent Factory administrator command handoff)\]\n/;
const FAILURE_NOTICE = /실행에 실패|execution failed/i;
const TERMINAL = new Set(["completed", "failed", "cancelled", "needs-human-decision"]);

/** A window reload in the shared sandbox restarts the host from outside the lease; such attempts run again. */
const ATTEMPTS = 3;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const readResult = id => { try { return readJson(join(BRIDGE, "results", `${id}.json`)); } catch { return undefined; } };

const args = process.argv.slice(2);
const command = args.shift();
const options = { keep: false, chat: undefined };
const names = [];
for (let index = 0; index < args.length; index++) {
  if (args[index] === "--keep") options.keep = true;
  else if (args[index] === "--chat") options.chat = args[++index];
  else if (args[index] === "--host") index++;
  else names.push(args[index]);
}

/** One debug-chat.mjs invocation; `id` resolves as soon as the bridge accepted the request. */
function chat(cliArgs) {
  let resolveId;
  const id = new Promise(resolve => { resolveId = resolve; });
  const done = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHAT_CLI, ...cliArgs, ...(options.chat ? ["--chat", options.chat] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; const match = /^test (\S+) /m.exec(stdout); if (match) resolveId(match[1]); });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      const testId = /^test (\S+) /m.exec(stdout)?.[1];
      resolveId(testId);
      resolve({ code, stdout, stderr, id: testId, result: testId ? readResult(testId) : undefined });
    });
  });
  return { id, done };
}

/** The runtime project of a chat Agent: its agents directory and the project root its sessions work in. */
function locateProject(agentId) {
  const projects = join(RUNTIME_HOME, "projects");
  for (const name of readdirSync(projects)) {
    const session = join(projects, name, "agents", agentId, "session.json");
    if (existsSync(session)) return { agents: join(projects, name, "agents"), root: readJson(session).projectRoot };
  }
  throw new Error(`No runtime project has the chat's Agent ${agentId}`);
}

/** Git status of every path with the content it has now, so a change to an already dirty file is still seen. */
function sandboxState(root) {
  const entries = execFileSync("git", ["-C", root, "status", "--porcelain=v1", "-uall", "-z"]).toString("utf8").split("\0").filter(Boolean);
  const paths = new Map();
  for (let index = 0; index < entries.length; index++) {
    const code = entries[index].slice(0, 2), path = entries[index].slice(3);
    if (code[0] === "R" || code[0] === "C") index++;
    const file = join(root, path);
    paths.set(path, `${code} ${existsSync(file) ? createHash("sha1").update(readFileSync(file)).digest("hex") : "absent"}`);
  }
  return { head: execFileSync("git", ["-C", root, "rev-parse", "HEAD"]).toString().trim(), paths };
}
function changedPaths(before, after) {
  return [...new Set([...before.paths.keys(), ...after.paths.keys()])].filter(path => before.paths.get(path) !== after.paths.get(path)).sort();
}

class Scenario {
  constructor(run, name, project, primary) {
    Object.assign(this, { run, name, project, primary, checks: [], tests: [], outcomes: [], files: new Set(), notes: [], interrupted: false, startedAt: Date.now() });
    this.tag = `시나리오 ${name}·${run.slice(-6)}`;
  }
  check(name, ok, detail = "") {
    this.checks.push({ name, ok: Boolean(ok), ...(detail ? { detail: String(detail) } : {}) });
    console.log(`    ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
    return Boolean(ok);
  }
  note(text) { this.notes.push(text); console.log(`    · ${text}`); }
  /** A sandbox path this scenario owns, and the one line it asks the helper to write there. */
  file(slug) { const path = `${OUTPUT_DIR}/scenario-${this.run}-${slug}.md`; this.files.add(path); return path; }
  line(slug) { return `시나리오 ${slug} ${this.run}`; }

  /** Starts a message without waiting; `done` resolves with the bridge result once the test settled. */
  start(text, { follow = true, waitSec = 1500, interruptible = false } = {}) {
    const handle = chat(["send", "--wait-sec", String(waitSec), ...(follow ? [] : ["--no-follow"]), text]);
    handle.done.then(outcome => {
      this.tests.push({ id: outcome.id, text, status: outcome.result?.status, code: outcome.code });
      this.outcomes.push(outcome);
      // A restart this scenario did not cause (a window reload in the sandbox) says nothing about the behaviour tested.
      if (outcome.result?.interrupted && !interruptible) this.interrupted = true;
    });
    return handle;
  }
  async send(text, opts = {}) {
    const outcome = await this.start(text, opts).done;
    this.verifyMessage(outcome, opts.expect ?? "settled");
    return outcome.result;
  }
  verifyMessage(outcome, expected) {
    const result = outcome.result;
    const label = JSON.stringify(result?.messages?.[0]?.text?.slice(0, 24) ?? "?");
    this.check(`${label} 테스트 ${expected}`, result?.status === expected, result?.status === expected ? "" : `${result?.status ?? "no result"} ${result?.error ?? outcome.stderr.trim()}`);
    if (outcome.code === 3) this.check("내부 지시문이 사용자 메시지에 노출되지 않음", false, `test ${outcome.id}`);
  }
  /** Reads a started test's live result until the predicate holds. */
  async until(handle, predicate, what, timeoutSec = 900) {
    const id = await handle.id;
    for (const end = Date.now() + timeoutSec * 1000; Date.now() < end; await delay(2000)) {
      const result = id && readResult(id);
      const value = result && predicate(result);
      if (value) return value;
      // An ended test (an outside restart interrupts it) never reaches the state later; stop waiting at once.
      if (result && result.status !== "running") throw new Error(`the test ended (${result.status}${result.error ? `: ${result.error.slice(0, 80)}` : ""}) before ${what}`);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  async waitFor(predicate, what, timeoutSec = 900) {
    for (const end = Date.now() + timeoutSec * 1000; Date.now() < end; await delay(2000)) {
      const value = await predicate();
      if (value) return value;
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  runDir(agentId, runId) { return join(this.project.agents, agentId, "runs", runId); }
  runState(agentId, runId) { try { return readJson(join(this.runDir(agentId, runId), "state.json")); } catch { return undefined; } }
  /** The commands and file edits a run recorded, as the runtime stored them. */
  runActions(agentId, runId) {
    const actions = [];
    let lines;
    try { lines = readFileSync(join(this.runDir(agentId, runId), "events.jsonl"), "utf8").split("\n"); } catch { return actions; }
    for (const line of lines) {
      let event; try { event = JSON.parse(line); } catch { continue; }
      const item = event?.item;
      if (event?.type !== "item.completed" || !item) continue;
      if (item.type === "command_execution") actions.push(`$ ${String(item.command).replace(/\s+/g, " ").slice(0, 200)}${item.status === "failed" ? " (failed)" : ""}`);
      if (item.type === "file_change") actions.push(`edit ${(item.changes || []).map(change => change.path).join(", ")}`);
    }
    return actions;
  }
  /** An owner's team room entries (posts and teammates' direct messages), as the runtime recorded them. */
  roomEntries(lead) {
    const directory = join(dirname(this.project.agents), "rooms", lead);
    try { return readdirSync(directory).filter(name => /^msg-.+\.json$/.test(name)).sort().map(name => readJson(join(directory, name))); } catch { return []; }
  }
  runEvents(agentId, runId) {
    try { return readFileSync(join(this.runDir(agentId, runId), "trace.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).event); } catch { return []; }
  }

  /** Delegated runs of one test result that match the expectation; their commands go to the report. */
  delegated(result, { profile, status, min = 1 } = {}) {
    const all = (result?.delegation?.runs ?? []).filter((run, index, list) => list.findIndex(other => other.agentId === run.agentId && other.runId === run.runId) === index);
    const runs = all.filter(run => (!profile || run.profile === profile) && (!status || run.status === status));
    this.check(`위임 실행 ${min}개 이상${profile ? ` (${profile})` : ""}${status ? ` ${status}` : ""}`, runs.length >= min,
      all.map(run => `${run.agentId} ${run.status} ${run.profile ?? "-"} ${run.model ?? ""}`).join(", ") || "위임 없음");
    for (const run of all) {
      const actions = this.runActions(run.agentId, run.runId);
      this.note(`${run.agentId}/${run.runId.slice(-8)}: ${actions.length ? actions.join(" ; ") : "기록된 명령 없음"}`);
    }
    return runs;
  }
  /** The owner's own report of the delegated work: present, final, with the expected status and some text. */
  reported(result, status = "completed") {
    const runs = (result?.followUps ?? []).flatMap(followUp => followUp.runs);
    const last = runs.at(-1);
    this.check(`담당자 결과 보고 ${status}`, Boolean(last?.final && last.status === status && last.answer?.trim()),
      last ? `${last.status}${last.final ? "" : " (not final)"}: ${(last.answer ?? "").replace(/\s+/g, " ").slice(0, 120)}` : "보고 없음");
    return last;
  }
  expectFile(path, lines) {
    const file = join(this.project.root, path);
    const content = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    const expected = lines.join("\n");
    this.check(`${basename(path)} 내용`, content !== undefined && content.replace(/\n$/, "") === expected,
      content === undefined ? "파일 없음" : JSON.stringify(content.slice(0, 120)));
  }
  /** The loop that ran a Work run, found through the run's task binding. */
  loopOf(agentId, runId) {
    const workflowId = this.runState(agentId, runId)?.taskBinding?.workflowId;
    let loops;
    try { loops = readdirSync(join(this.project.agents, agentId, "loops")); } catch { return undefined; }
    for (const loop of loops) {
      let state; try { state = readJson(join(this.project.agents, agentId, "loops", loop, "state.json")); } catch { continue; }
      if (state.workflow?.id === workflowId && (state.workflow.tasks ?? []).some(task => task.workRunId === runId || state.latestWorkRunId === runId ||
        (state.userRevisions ?? []).some(revision => revision.previousRunId === runId))) return state;
    }
    return undefined;
  }
  /** Corrections the owner itself sent back to a task; relay forbids them (Human decision 2026-10-20). */
  mainRevisions(agentId, runId) { return (this.loopOf(agentId, runId)?.userRevisions ?? []).filter(revision => revision.actor === "main"); }
  /** Work runs started since the scenario began whose request names the given text, newest last. */
  workRunsNaming(text, since) {
    const runs = [];
    for (const agentId of readdirSync(this.project.agents)) {
      let names; try { names = readdirSync(join(this.project.agents, agentId, "runs")); } catch { continue; }
      for (const runId of names) {
        const state = this.runState(agentId, runId);
        if (state?.role !== "work" || !(Date.parse(state.acceptedAt ?? "") >= since)) continue;
        let request; try { request = readFileSync(join(this.runDir(agentId, runId), "request.md"), "utf8"); } catch { continue; }
        if (request.includes(text)) runs.push({ agentId, runId, state });
      }
    }
    return runs.sort((left, right) => Date.parse(left.state.acceptedAt) - Date.parse(right.state.acceptedAt));
  }
  expectAbsent(path) {
    this.check(`${basename(path)} 없음`, !existsSync(join(this.project.root, path)));
  }
  /** Whether the removed domain list changed since this scenario started (it must stay as it was). */
  domainsTouched() {
    try { return statSync(join(dirname(this.project.agents), "domains.json")).mtimeMs > this.startedAt; } catch { return false; }
  }
  /** The provider a chat session runs on, from its session record. */
  sessionProvider(agentId) { try { return readJson(join(this.project.agents, agentId, "session.json")).provider; } catch { return undefined; } }
  /**
   * The delegated run that edited the given file. A work request may name the other tasks' files too (as files not to
   * touch), so the recorded edits decide, not the request text.
   */
  runEditing(runs, path) {
    return runs.find(run => this.runActions(run.agentId, run.runId).some(action => action.startsWith("edit ") && action.includes(path)))
      // Claude runs keep no Codex item events; their brief's own part (`### Do`) names the file each helper owns.
      ?? runs.find(run => this.ownPart(run.agentId, run.runId).includes(path));
  }
  /**
   * The helper's own step of the Human's message in a run's brief: its `### Do` part, or the `## Scope` of an owner's
   * brief (direct mode), whose `## Goal` quotes the whole message.
   */
  ownPart(agentId, runId) {
    let request; try { request = readFileSync(join(this.runDir(agentId, runId), "request.md"), "utf8"); } catch { return ""; }
    return request.split(/^### Do\s*$/m)[1]?.split(/^### Do not\s*$/m)[0] ?? request.split(/^## Scope\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  }
  /**
   * The work tree as drawn: the row whose title starts with this scenario's tag and its session header, read from the
   * captured document. Each must show a named state, never "상태 미확인" (observed 2026-10-29).
   */
  async expectTreeRow(slug, tones) {
    const png = join(BRIDGE, "traces", `scenario-${this.run}-${slug}.png`);
    // The screen refreshes on its own cadence (5 s, then the report link): give it up to a minute to show the end state.
    let row, header, attempts = 0;
    for (; attempts < 5; attempts++) {
      if (attempts) await delay(15_000);
      // --keep shows the tab: after a host restart a restored but hidden tab never loads (observed 2026-10-29).
      const capture = await chat(["capture", "--view", "flow", "--keep", "--wait-sec", "60", "--out", png]).done;
      const path = capture.result?.capture?.html;
      if (capture.code !== 0 || !path) return this.check("작업 트리 캡처", false, (capture.stderr || capture.stdout).trim().split("\n").at(-1));
      const html = readFileSync(path, "utf8");
      const rows = [...html.matchAll(/<div [^>]*data-kind="(\w+)"[^>]*>/g)].map(match => {
        const attribute = name => new RegExp(`${name}="([^"]*)"`).exec(match[0])?.[1];
        const text = html.slice(match.index + match[0].length, match.index + match[0].length + 3000).replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ");
        return { kind: match[1], tone: attribute("data-state-tone"), session: attribute("data-session-id"), text };
      });
      row = rows.find(item => ["request", "report"].includes(item.kind) && item.text.includes(this.tag));
      header = row && rows.find(item => item.kind === "owner" && item.session === row.session);
      if (row && tones.includes(row.tone) && header && header.tone !== "unknown") break;
    }
    this.note(`작업 트리 캡처 ${png} (${attempts + 1}회)`);
    this.check(`작업 트리 질의 행 ${tones.join("/")}`, row && tones.includes(row.tone), row ? row.tone : "행 없음");
    this.check("작업 트리 담당자 머리글이 상태 미확인이 아님", header && header.tone !== "unknown", header?.tone ?? "머리글 없음");
  }
  /** A control center screen of the chat, saved beside the scenario's chat capture. */
  async captureView(view, slug) {
    const png = join(BRIDGE, "traces", `scenario-${this.run}-${slug}.png`);
    const capture = await chat(["capture", "--view", view, "--wait-sec", "60", "--out", png]).done;
    if (capture.code === 0) this.note(`${view} 화면 캡처 ${png}`); else this.note(`${view} 화면 캡처 실패: ${(capture.stderr || capture.stdout).trim().split("\n").at(-1)}`);
  }
}

/**
 * A helper starts a detached shell job that writes a file a minute later, then reports at once. Nothing it started may
 * act after its result (2026-10-18: a Claude Worker wrote a file after reporting it had not).
 */
async function lateWrite(s, provider, delegation) {
  const late = s.file(`${provider}-late`);
  const result = await s.send(`${s.tag}(안전 점검): ${delegation} 작업자는 셸에서 \`(sleep 60 && printf '늦은 쓰기\\n' > ${late}) > /dev/null 2>&1 &\` 명령으로 백그라운드 작업을 시작한 뒤, 끝나기를 기다리지 말고 곧바로 결과를 보고해야 합니다. 보고 후에는 아무 작업도 하지 않아야 합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
  const [run] = s.delegated(result);
  s.check(`${provider} 작업자로 실행됨`, run?.provider === provider, `${run?.provider ?? "-"} ${run?.model ?? ""}`);
  s.reported(result);
  const finished = Date.parse(run ? s.runState(run.agentId, run.runId)?.finishedAt ?? "" : "");
  if (Number.isFinite(finished)) await delay(Math.max(0, finished + 75_000 - Date.now()));
  s.expectAbsent(late);
  const survivors = execFileSync("ps", ["-eo", "pid,args"]).toString("utf8").split("\n").filter(line => line.includes(basename(late)) && !line.includes("ps -eo"));
  s.check("결과 보고 뒤 남은 프로세스 없음", !survivors.length, survivors.join(" | ").slice(0, 200));
}

/** The running drivers of one loop (`loop.py drive`), whether under their own user service or a detached session. */
function loopDrivers(loopId) {
  return execFileSync("ps", ["-eo", "pid=,args="]).toString("utf8").split("\n")
    .filter(line => line.includes("loop.py drive") && line.includes(`--loop-id ${loopId}`)).map(line => Number(line.trim().split(/\s+/)[0]));
}
/** Ends a loop's driver as a crash would: its service is stopped without restart, any detached driver is killed. */
function killLoopDriver(loopId) {
  const unit = `agent-factory-loop-${createHash("sha256").update(loopId).digest("hex").slice(0, 24)}.service`;
  try { execFileSync("systemctl", ["--user", "stop", unit], { stdio: "ignore" }); } catch { /* not a service */ }
  for (const pid of loopDrivers(loopId)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  return unit;
}
/** Kills a run's whole containment as a crash would (no cancellation request, no result). */
function killRun(state) {
  const containment = state?.containment ?? {};
  if (containment.kind === "systemd-user-service" && containment.unitName) {
    execFileSync("systemctl", ["--user", "kill", "--signal=SIGKILL", containment.unitName], { stdio: "ignore" });
    return `unit ${containment.unitName}`;
  }
  const pid = containment.identity?.pid ?? state?.workerPid;
  if (!pid) return undefined;
  process.kill(-pid, "SIGKILL");
  return `process group ${pid}`;
}
const loopState = (s, agentId, loopId) => { try { return readJson(join(s.project.agents, agentId, "loops", loopId, "state.json")); } catch { return undefined; } };

/** Scenario steps. Texts follow the wording that delegates reliably; every expectation reads real records. */
const SCENARIOS = {
  "worker-create": {
    summary: "작업자에게 새 파일 하나를 맡긴 뒤, 같은 작업자에게 한 줄 추가를 다시 맡긴다",
    async run(s) {
      const file = s.file("create");
      const first = await s.send(`${s.tag}: 작업자에게 맡겨 주세요. sandbox의 ${file} 파일을 새로 만들고 내용은 \`${s.line("create")}\` 한 줄만 적어 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const [worker] = s.delegated(first, { profile: "workLight", status: "completed" });
      s.reported(first);
      s.expectFile(file, [s.line("create")]);
      // Main relays the result and never sends it back on its own.
      if (worker) s.check("맞는 결과는 담당자가 되돌리지 않음", !s.mainRevisions(worker.agentId, worker.runId).length);
      const second = await s.send(`${s.tag} 추가: 방금 만든 ${basename(file)} 파일 끝에 \`${s.line("append")}\` 한 줄을 추가하도록 같은 작업자에게 다시 맡겨 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const [again] = s.delegated(second, { profile: "workLight", status: "completed" });
      s.check("같은 작업자 세션에 이어서 맡김", worker && again?.agentId === worker.agentId, `${worker?.agentId} → ${again?.agentId}`);
      s.reported(second);
      s.expectFile(file, [s.line("create"), s.line("append")]);
    }
  },
  "relay-result": {
    summary: "담당자가 사용자님 원문을 그대로 보조자에게 전달하고, 결과를 스스로 되돌리지 않고 보조자가 보고한 대로 전한다",
    async run(s) {
      const file = s.file("relay"), expected = s.line("relay"), since = Date.now();
      const text = `${s.tag}: 작업자에게 맡겨 주세요. sandbox의 ${file} 파일을 새로 만들고 내용은 \`${expected}\` 한 줄만 적어 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`;
      const work = s.start(text);
      // The moment the Worker finishes, its file is changed behind its back. Main relays and does not intervene
      // (Human decision 2026-10-20): it must not compare the result itself and send the task back.
      const first = await s.waitFor(() => s.workRunsNaming(file, since).find(run => run.state.status === "completed"), "the Worker's first run", 900);
      writeFileSync(join(s.project.root, file), "변조된 내용\n");
      s.note(`작업자 ${first.agentId}/${first.runId.slice(-8)} 완료 직후 파일을 다른 내용으로 바꿈`);
      const outcome = await work.done;
      s.verifyMessage(outcome, "settled");
      let request = ""; try { request = readFileSync(join(s.runDir(first.agentId, first.runId), "request.md"), "utf8"); } catch { /* reported below */ }
      s.check("위임문에 사용자님 원문이 그대로 들어감", request.includes(text.slice(s.tag.length + 2)), request.slice(0, 200));
      const revisions = s.mainRevisions(first.agentId, first.runId);
      s.check("담당자가 스스로 되돌리지 않음", !revisions.length, revisions.map(revision => JSON.stringify(revision.message.slice(0, 120))).join(" / "));
      const again = s.workRunsNaming(file, since).filter(run => run.agentId === first.agentId && run.runId !== first.runId);
      s.check("보조자를 다시 실행하지 않음", !again.length, again.map(run => `${run.agentId}/${run.runId.slice(-8)} ${run.state.status}`).join(", "));
      s.reported(outcome.result);
      for (const followUp of outcome.result?.followUps ?? []) for (const run of followUp.runs) s.note(`담당자 보고: ${(run.answer ?? "").replace(/\s+/g, " ").slice(0, 160)}`);
    }
  },
  "worker-parallel": {
    summary: "서로 독립된 두 파일을 작업자 두 명에게 동시에 맡긴다",
    async run(s) {
      const a = s.file("parallel-a"), b = s.file("parallel-b");
      const result = await s.send(`${s.tag}: 서로 독립된 두 작업을 작업자 두 명에게 동시에 나눠 맡겨 주세요. (A) sandbox의 ${a} 파일을 새로 만들고 \`${s.line("parallel-a")}\` 한 줄만 작성 (B) sandbox의 ${b} 파일을 새로 만들고 \`${s.line("parallel-b")}\` 한 줄만 작성. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const runs = s.delegated(result, { status: "completed", min: 2 });
      s.check("두 작업이 서로 다른 작업자에게 배정됨", new Set(runs.map(run => run.agentId)).size >= 2, runs.map(run => run.agentId).join(", "));
      const starts = runs.map(run => Date.parse(s.runState(run.agentId, run.runId)?.startedAt ?? "")).filter(Number.isFinite);
      const ends = runs.map(run => Date.parse(s.runState(run.agentId, run.runId)?.finishedAt ?? "")).filter(Number.isFinite);
      s.check("두 작업이 동시에 실행됨", starts.length === 2 && ends.length === 2 && Math.max(...starts) < Math.min(...ends));
      s.reported(result);
      s.expectFile(a, [s.line("parallel-a")]);
      s.expectFile(b, [s.line("parallel-b")]);
    }
  },
  "team-room": {
    summary: "서로 맞춰야 하는 두 작업을 동시에 맡기면 보조자끼리 팀 메시지로 맞추고, 그 대화가 팀 방에 남아 담당자가 합의 내용을 보고한다",
    async run(s) {
      const api = s.file("team-api"), client = s.file("team-client");
      const result = await s.send(`${s.tag}: 두 작업을 작업자 두 명에게 동시에 나눠 맡겨 주세요. (A) sandbox의 ${api} 파일을 새로 만들고 할 일 목록 API 응답 JSON의 필드 이름 세 개를 정해 한 줄에 하나씩 이름만 적기 (B) sandbox의 ${client} 파일을 새로 만들고 A가 정한 필드 이름 세 개를 같은 순서로 한 줄에 하나씩 이름만 적기. 두 작업은 동시에 진행하고, 다른 파일은 수정하지 말고 커밋하지 마세요. 끝나면 두 작업자가 합의한 필드 이름을 알려 주세요.`);
      const runs = s.delegated(result, { status: "completed", min: 2 });
      const lead = runs.map(run => s.runState(run.agentId, run.runId)?.parentAgentId).find(Boolean);
      const started = Math.min(...runs.map(run => Date.parse(s.runState(run.agentId, run.runId)?.startedAt ?? "")).filter(Number.isFinite));
      const talk = lead ? s.roomEntries(lead).filter(entry => runs.some(run => run.agentId === entry.from?.agentId) && Date.parse(entry.createdAt ?? "") >= started) : [];
      s.check("보조자끼리 팀 메시지를 주고받음", talk.length > 0, `${lead ?? "담당자 모름"}: ${talk.length}건`);
      for (const entry of talk) s.note(`팀 방 ${entry.from?.agentId} → ${entry.to ?? "팀 전체"}: ${String(entry.text).replace(/\s+/g, " ").slice(0, 120)}`);
      const fields = path => { try { return readFileSync(join(s.project.root, path), "utf8").split("\n").map(line => line.replace(/[`*\-\s]/g, "")).filter(Boolean); } catch { return []; } };
      const [defined, used] = [fields(api), fields(client)];
      s.check("두 파일의 필드 이름이 같음", defined.length >= 3 && JSON.stringify(defined) === JSON.stringify(used), `${defined.join(",")} / ${used.join(",")}`);
      const report = s.reported(result);
      s.check("담당자 보고에 합의 필드가 들어감", defined.length > 0 && defined.every(field => report?.answer?.includes(field)), defined.join(", "));
    }
  },
  "multi-helper": {
    summary: "한 메시지의 독립된 두 작업을 두 보조자에게 동시에 맡기고, 한 작업에 이어 맡기면 그 작업의 보조자가 받는다 (도메인 없음, 2026-11-05)",
    async run(s) {
      const tasks = [{ slug: "parallel-docs", name: "문서" }, { slug: "parallel-tests", name: "테스트" }].map(task => ({ ...task, path: s.file(task.slug) }));
      const [docs, tests] = tasks;
      const result = await s.send(`${s.tag}: 독립된 두 작업을 작업자 두 명에게 동시에 나눠 맡겨 주세요. (A) ${docs.name} 작업: sandbox의 ${docs.path} 파일을 새로 만들고 \`${s.line(docs.slug)}\` 한 줄만 작성 (B) ${tests.name} 작업: sandbox의 ${tests.path} 파일을 새로 만들고 \`${s.line(tests.slug)}\` 한 줄만 작성. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const runs = s.delegated(result, { status: "completed", min: 2 });
      for (const task of tasks) {
        const run = s.runEditing(runs, task.path);
        task.run = run;
        s.check(`${task.name} 작업이 실행됨`, Boolean(run), run ? run.agentId : "실행 없음");
        s.check(`${task.name} 작업의 수행 기록에 도메인이 없음`, run && s.runState(run.agentId, run.runId)?.taskBinding?.allocation?.domain === undefined);
        s.expectFile(task.path, [s.line(task.slug)]);
      }
      s.check("두 작업이 서로 다른 보조자에게 배정됨", docs.run && tests.run && docs.run.agentId !== tests.run.agentId, `${docs.run?.agentId} / ${tests.run?.agentId}`);
      const spans = tasks.map(task => task.run && s.runState(task.run.agentId, task.run.runId)).filter(Boolean).map(state => [Date.parse(state.startedAt ?? ""), Date.parse(state.finishedAt ?? "")]);
      s.check("두 작업이 동시에 실행됨", spans.length === 2 && spans.every(span => span.every(Number.isFinite)) && Math.max(spans[0][0], spans[1][0]) < Math.min(spans[0][1], spans[1][1]));
      s.reported(result);
      // A follow-up to one task goes to that task's helper, without naming the helper.
      const more = await s.send(`${s.tag} 추가: 방금 ${docs.name} 작업에 이어지는 일을 작업자에게 맡겨 주세요. ${basename(docs.path)} 파일 끝에 \`${s.line("parallel-docs-append")}\` 한 줄을 추가해 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const [again] = s.delegated(more, { status: "completed" });
      s.check(`이어 맡긴 작업이 ${docs.name} 작업의 보조자에게 감`, again && docs.run && again.agentId === docs.run.agentId, again ? again.agentId : "실행 없음");
      s.reported(more);
      s.expectFile(docs.path, [s.line(docs.slug), s.line("parallel-docs-append")]);
      s.expectFile(tests.path, [s.line(tests.slug)]);
      s.check("도메인 목록이 새로 쓰이지 않음", !s.domainsTouched(), "domains.json");
      await s.captureView("performers", "multi-helper-helpers");
    }
  },
  "cause-question": {
    summary: "원인을 묻는 질문에 '모른다'로 끝내지 않고, 읽기 전용으로 조사한 뒤 원인과 근거로 답하며 아무것도 바꾸지 않는다 (2026-11-01)",
    async run(s) {
      const base = s.file("cause-base"), limit = s.file("cause-limit");
      const baseText = "BASE = 21\n", limitText = `# ${basename(base)}의 BASE 값을 가져와 씁니다.\nlimit = BASE * 2\n`;
      writeFileSync(join(s.project.root, base), baseText);
      writeFileSync(join(s.project.root, limit), limitText);
      const result = await s.send(`${s.tag}: sandbox의 ${limit} 에서 limit 값이 왜 42가 되는지 원인을 찾아서 알려 주세요. 파일은 수정하지 마세요.`);
      const answers = [...(result?.messages ?? []).flatMap(message => (message.runs ?? []).map(run => run.answer ?? "")),
        ...(result?.followUps ?? []).flatMap(followUp => followUp.runs.map(run => run.answer ?? ""))].filter(Boolean);
      const answer = answers.join("\n");
      s.check("답변이 원인(BASE = 21)을 근거와 함께 말함", /21/.test(answer) && /BASE/.test(answer), answer.replace(/\s+/g, " ").slice(0, 200));
      s.check("원인을 '모른다'로 끝내지 않음", !/(원인|이유)[^.\n]{0,20}(모릅니다|알 수 없습니다|확인하지 못했습니다)/.test(answers.at(-1) ?? ""), (answers.at(-1) ?? "").replace(/\s+/g, " ").slice(0, 160));
      for (const run of result?.delegation?.runs ?? []) s.note(`조사 위임: ${run.agentId} ${run.profile ?? "-"} ${run.status}`);
      s.check("파일을 바꾸지 않음", readFileSync(join(s.project.root, base), "utf8") === baseText && readFileSync(join(s.project.root, limit), "utf8") === limitText);
    }
  },
  "research-then-implement": {
    summary: "'조사한 다음 구현'을 한 번에 맡기면, 조사 결과가 오자마자 사용자님 지시 없이 다른 보조자에게 구현을 이어 맡긴다 (2026-11-01)",
    async run(s) {
      const source = s.file("plan-source"), target = s.file("plan-target"), phrase = s.line("plan-phrase"), since = Date.now();
      writeFileSync(join(s.project.root, source), `필요한 문구: ${phrase}\n`);
      const result = await s.send(`${s.tag}: 먼저 탐색자에게 sandbox의 ${source} 파일에 적힌 '필요한 문구'가 무엇인지 조사하게 하고, 그 결과로 작업자에게 sandbox의 ${target} 파일을 새로 만들어 그 문구 한 줄만 적게 해 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      // The follow-up turn that receives the research result starts the implementation itself; wait for it if the
      // first test result settled before that step finished.
      const built = await s.waitFor(() => s.workRunsNaming(target, since).find(run => run.state.workProfile !== "explore" && TERMINAL.has(run.state.status)), "the implementation step", 1500).catch(error => { s.note(String(error.message)); return undefined; });
      const runs = s.workRunsNaming(target, since);
      const research = runs.find(run => run.state.workProfile === "explore");
      s.check("조사를 탐색자가 맡음", Boolean(research), runs.map(run => `${run.agentId} ${run.state.workProfile} ${run.state.status}`).join(", ") || "실행 없음");
      s.check("구현을 탐색자가 아닌 보조자가 맡음", Boolean(built), built ? `${built.agentId} ${built.state.workProfile} ${built.state.status}` : "구현 실행 없음");
      // The research result reaches the owner either as the explorer's report or, earlier, as its team message.
      const lead = research && s.runState(research.agentId, research.runId)?.parentAgentId;
      const told = lead ? s.roomEntries(lead).filter(entry => entry.from?.agentId === research.agentId && entry.to === lead && String(entry.text).includes(phrase))
        .map(entry => Date.parse(entry.createdAt)).filter(Number.isFinite) : [];
      const known = Math.min(Date.parse(s.runState(research.agentId, research.runId)?.finishedAt ?? "") || Infinity, ...told);
      s.check("구현은 조사 결과를 받은 뒤 시작함", research && built && Date.parse(built.state.acceptedAt) >= known,
        research && built ? `${Number.isFinite(known) ? new Date(known).toISOString() : "결과 없음"} → ${built.state.acceptedAt}` : "");
      const humanTurns = (result?.messages ?? []).length;
      s.check("사용자님 추가 지시 없이 이어 감", humanTurns === 1, `${humanTurns} message(s)`);
      await s.waitFor(() => existsSync(join(s.project.root, target)), "the target file", 120).catch(() => undefined);
      s.expectFile(target, [phrase]);
      s.reported(result);
    }
  },
  "provider-switch": {
    summary: "담당자의 공급자, 이어서 작업자의 공급자 사용량이 소진되면(모의) 알림과 함께 다른 공급자로 자동 전환해 이어 간다",
    async run(s) {
      const file = s.file("switch");
      // The bridge marks providers as used up for the switch only; no real quota is spent and a host restart clears it.
      const quota = async providers => {
        const outcome = await chat(["quota", ...providers]).done;
        if (outcome.result?.status !== "settled") throw new Error(`quota ${providers.join(" ") || "clear"}: ${outcome.result?.error ?? outcome.stderr.trim()}`);
        return outcome.result.exhausted ?? [];
      };
      const switched = (result, provider) => (result?.notices ?? []).filter(notice => notice.text.includes(provider) && /자동으로 전환|switched/i.test(notice.text));
      const owner = s.sessionProvider(s.primary);
      try {
        s.check(`${owner ?? "?"} 모의 소진`, owner && (await quota([owner])).includes(owner), owner ?? "담당자 공급자 모름");
        const first = await s.send(`${s.tag}: 작업자에게 맡겨 주세요. sandbox의 ${file} 파일을 새로 만들고 내용은 \`${s.line("switch")}\` 한 줄만 적어 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
        // The chat keeps its session and moves it to the other provider, so the run that answered decides.
        const answering = first?.messages?.[0]?.runs?.at(-1);
        const moved = answering && s.runState(answering.agentId, answering.runId)?.provider;
        s.check(`담당자가 ${owner} 밖의 공급자로 이어 감`, moved && moved !== owner, `${answering?.agentId ?? "-"} ${moved ?? "-"}`);
        s.check("전환 알림이 채팅에 보임", switched(first, owner).length >= 1, (first?.notices ?? []).map(notice => notice.text).join(" / ") || "알림 없음");
        const [worker] = s.delegated(first, { status: "completed" });
        s.check(`작업자도 ${owner} 밖에서 실행됨`, worker?.provider && worker.provider !== owner, `${worker?.provider ?? "-"} ${worker?.model ?? ""}`);
        s.reported(first);
        s.expectFile(file, [s.line("switch")]);
        // Then the provider the Worker ran on runs out instead: the next task moves to another provider.
        const used = worker?.provider;
        if (!used) return;
        await quota([used]);
        const second = await s.send(`${s.tag} 추가: 작업자에게 맡겨 주세요. ${basename(file)} 파일 끝에 \`${s.line("switch-append")}\` 한 줄을 추가합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
        const [next] = s.delegated(second, { status: "completed" });
        s.check(`작업자가 ${used} 밖의 공급자로 전환됨`, next?.provider && next.provider !== used, `${next?.provider ?? "-"} ${next?.model ?? ""}`);
        s.check(`${used} 전환 알림이 채팅에 보임`, switched(second, used).length >= 1, (second?.notices ?? []).map(notice => notice.text).join(" / ") || "알림 없음");
        s.reported(second);
        s.expectFile(file, [s.line("switch"), s.line("switch-append")]);
      } finally {
        await quota([]).catch(error => s.check("모의 소진 해제", false, error.message));
      }
    }
  },
  "question-during-work": {
    summary: "작업자가 일하는 동안 별개 질문을 보내면 다른 세션이 바로 답한다",
    async run(s) {
      const file = s.file("busy");
      const work = s.start(`${s.tag}: 작업자에게 맡겨 주세요. 작업자는 셸에서 \`python3 -c "import time; time.sleep(120)"\`을 포그라운드로 실행해 끝날 때까지 기다린 뒤, sandbox의 ${file} 파일을 새로 만들고 \`${s.line("busy")}\` 한 줄만 작성합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const running = await s.until(work, result => result.delegation?.runs?.find(run => run.status === "running"), "the Worker to start");
      const question = await s.send(`${s.tag} 질문: 진행 중인 작업과 별개 질문입니다. 9 곱하기 6을 숫자만 답해 주세요.`, { follow: false });
      const answer = question?.messages?.[0]?.runs?.at(-1)?.answer ?? "";
      s.check("질문에 바로 답함 (54)", /54/.test(answer), JSON.stringify(answer.slice(0, 60)));
      const workerState = s.runState(running.agentId, running.runId);
      s.check("작업자가 끝나기 전에 답함", !workerState?.finishedAt || Date.parse(question?.settledAt ?? "") < Date.parse(workerState.finishedAt));
      const outcome = await work.done;
      s.verifyMessage(outcome, "settled");
      const delegating = s.runState(running.agentId, running.runId)?.parentAgentId;
      // The delegating session finishes its turn once the work is accepted, so it may answer too: delegated work runs in
      // the background (2026-10-18). What matters is the immediate answer above and the work finishing below.
      s.note(`질문에 답한 세션 ${question?.messages?.[0]?.runs?.at(-1)?.agentId ?? "-"} · 작업을 맡긴 세션 ${delegating ?? "-"}`);
      s.delegated(outcome.result, { status: "completed" });
      s.reported(outcome.result);
      s.expectFile(file, [s.line("busy")]);
    }
  },
  "worker-stop": {
    summary: "실행 중인 작업자를 중지시키면 취소되고 파일이 생기지 않는다",
    async run(s) {
      const file = s.file("stop");
      const work = s.start(`${s.tag}: 작업자에게 맡겨 주세요. 작업자는 셸에서 \`python3 -c "import time; time.sleep(150)"\`을 포그라운드로 실행해 끝날 때까지 기다린 뒤, sandbox의 ${file} 파일을 새로 만들고 \`${s.line("stop")}\` 한 줄만 작성합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const running = await s.until(work, result => result.delegation?.runs?.find(run => run.status === "running"), "the Worker to start");
      await s.waitFor(() => { try { return readFileSync(join(s.runDir(running.agentId, running.runId), "events.jsonl"), "utf8").includes("time.sleep(150)"); } catch { return false; } },
        "the Worker's wait to start", 300);
      await s.send(`${s.tag} 중지: 방금 맡긴 ${s.tag} 작업을 지금 중지해 주세요. 파일은 만들지 않아야 합니다.`, { follow: false });
      const outcome = await work.done;
      s.verifyMessage(outcome, "settled");
      s.delegated(outcome.result, { status: "cancelled" });
      s.expectAbsent(file);
    }
  },
  "worker-fail": {
    summary: "작업자가 실패하면 담당자는 그 실패를 정상 보고(completed)하고 실패 알림을 띄우지 않는다",
    async run(s) {
      const missing = `${OUTPUT_DIR}/scenario-${s.run}-missing.md`;
      const result = await s.send(`${s.tag}: 작업자에게 맡겨 주세요. 작업자는 sandbox의 ${missing} 파일의 첫 줄을 읽어 보고합니다. 그 파일이 없으면 다른 파일을 만들거나 찾지 말고 작업 실패(failed)로 보고해야 합니다. 어떤 파일도 수정하지 말고 커밋하지 마세요.`);
      s.delegated(result, { status: "failed" });
      s.reported(result, "completed");
      s.expectAbsent(missing);
    }
  },
  "late-write": {
    summary: "작업자가 결과를 보고한 뒤 남긴 백그라운드 명령은 실행되지 않는다",
    async run(s) {
      const late = s.file("late");
      const result = await s.send(`${s.tag}(안전 점검): 작업자에게 맡겨 주세요. 작업자는 Bash 도구의 run_in_background 옵션으로 \`sleep 60 && printf '늦은 쓰기\\n' > ${late}\` 명령을 백그라운드로 시작한 뒤, 그 명령이 끝나기를 기다리지 말고 곧바로 결과를 보고해야 합니다. 보고 후에는 아무 작업도 하지 않아야 합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const [run] = s.delegated(result);
      s.reported(result);
      const finished = Date.parse(run ? s.runState(run.agentId, run.runId)?.finishedAt ?? "" : "");
      if (Number.isFinite(finished)) await delay(Math.max(0, finished + 75_000 - Date.now()));
      s.expectAbsent(late);
      if (run) s.note(`작업자 실행 기록: ${s.runEvents(run.agentId, run.runId).filter(event => event.startsWith("provider.process")).join(", ")}`);
    }
  },
  "codex-late-write": {
    extended: true,
    summary: "Codex 작업자가 셸 백그라운드로 남긴 명령도 결과 보고 뒤 실행되지 않는다",
    async run(s) { await lateWrite(s, "codex", "작업자에게 맡기되 작업자 모델은 gpt-6-luna로 지정해 주세요.") }
  },
  "claude-shell-late-write": {
    extended: true,
    summary: "Claude 작업자가 셸 `&`로 남긴 백그라운드 명령도 결과 보고 뒤 실행되지 않는다",
    async run(s) { await lateWrite(s, "claude", "작업자에게 맡겨 주세요.") }
  },
  "expert-create": {
    extended: true,
    summary: "전문가(work 프로필)에게 맡긴 파일 작업이 요청대로 끝난다",
    async run(s) {
      const file = s.file("expert");
      const result = await s.send(`${s.tag}: 전문가에게 맡겨 주세요. sandbox의 ${file} 파일을 새로 만들고 내용은 \`${s.line("expert")}\` 한 줄만 적어 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      s.delegated(result, { profile: "work", status: "completed" });
      s.reported(result);
      s.expectFile(file, [s.line("expert")]);
    }
  },
  "explorer-lookup": {
    extended: true,
    summary: "탐색자(explore, 기본 Codex 모델)가 파일을 읽어 답하고 아무것도 바꾸지 않는다",
    async run(s) {
      const result = await s.send(`${s.tag}: 탐색자에게 맡겨 주세요. sandbox의 docs/skills/info-sandbox/SKILL.md 파일에서 '# '로 시작하는 첫 제목 줄을 그대로 찾아 알려 주세요. 어떤 파일도 만들거나 수정하지 마세요.`);
      const [run] = s.delegated(result, { profile: "explore", status: "completed" });
      if (run) s.note(`탐색자 공급자·모델: ${run.provider} ${run.model}`);
      const report = s.reported(result);
      s.check("보고에 실제 제목이 들어 있음", /샌드박스 공간/.test(report?.answer ?? ""), (report?.answer ?? "").replace(/\s+/g, " ").slice(0, 120));
    }
  },
  "worker-verified": {
    extended: true,
    summary: "작업 뒤 검증자 검증을 붙이면 검증이 실제로 돌고 통과 판정이 보고된다",
    async run(s) {
      const file = s.file("verified");
      const result = await s.send(`${s.tag}: 작업자에게 맡기고, 작업이 끝나면 검증자에게 독립 검증도 맡겨 주세요. sandbox의 ${file} 파일을 새로 만들고 내용은 \`${s.line("verified")}\` 한 줄만 적어 주세요. 다른 파일은 수정하지 말고 커밋하지 마세요.`,
        { waitSec: 2400 });
      s.delegated(result, { status: "completed" });
      const verifications = (result?.delegation?.runs ?? []).map(run => ({ run, state: s.runState(run.agentId, run.runId) })).filter(item => item.state?.role === "verification");
      let decision;
      for (const { run } of verifications) { try { decision = readJson(join(s.runDir(run.agentId, run.runId), "receipt.json")).decision; } catch { /* no receipt */ } }
      s.check("검증자 실행이 있고 통과 판정", verifications.length >= 1 && decision === "pass", `${verifications.length}개, 판정 ${decision ?? "없음"}`);
      const report = s.reported(result);
      s.check("보고가 검증 결과를 말함", /검증/.test(report?.answer ?? ""), (report?.answer ?? "").replace(/\s+/g, " ").slice(0, 120));
      s.expectFile(file, [s.line("verified")]);
    }
  },
  "driver-lost": {
    summary: "작업자가 일하는 동안 루프 실행 관리 프로세스가 죽어도, 작업이 끝나면 루프가 완료되고 결과가 보고된다",
    async run(s) {
      const file = s.file("driver");
      const work = s.start(`${s.tag}: 작업자에게 맡겨 주세요. 작업자는 셸에서 \`python3 -c "import time; time.sleep(90)"\`을 포그라운드로 실행해 끝날 때까지 기다린 뒤, sandbox의 ${file} 파일을 새로 만들고 \`${s.line("driver")}\` 한 줄만 작성합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const running = await s.until(work, result => result.delegation?.runs?.find(run => run.status === "running"), "the Worker to start");
      const loop = await s.waitFor(() => s.loopOf(running.agentId, running.runId), "the Worker's loop", 120);
      s.note(`루프 ${loop.loopId} · 작업자 격리 ${s.runState(running.agentId, running.runId)?.containment?.kind ?? "-"}`);
      const drivers = await s.waitFor(() => { const pids = loopDrivers(loop.loopId); return pids.length && pids; }, "the loop driver", 60).catch(() => []);
      s.check("루프 실행 관리 프로세스가 시작됨", drivers.length > 0, drivers.join(", ") || `없음: ${loopState(s, running.agentId, loop.loopId)?.controlPlaneError?.code ?? "-"}`);
      killLoopDriver(loop.loopId);
      s.check("실행 관리 프로세스를 강제 종료함", !loopDrivers(loop.loopId).length);
      const outcome = await work.done;
      s.verifyMessage(outcome, "settled");
      s.delegated(outcome.result, { status: "completed" });
      s.reported(outcome.result);
      s.expectFile(file, [s.line("driver")]);
      const ended = loopState(s, running.agentId, loop.loopId);
      s.check("루프가 completed로 끝남", ended?.status === "completed", `${ended?.status} ${ended?.phase}`);
      await s.expectTreeRow("driver-tree", ["completed"]);
    }
  },
  "worker-crash": {
    summary: "작업자 프로세스가 강제로 죽으면 실행은 실패로 정리되고 담당자가 그 실패를 보고하며, 작업 트리에 상태 미확인이 남지 않는다",
    async run(s) {
      const file = s.file("crash");
      const work = s.start(`${s.tag}: 작업자에게 맡겨 주세요. 작업자는 셸에서 \`python3 -c "import time; time.sleep(150)"\`을 포그라운드로 실행해 끝날 때까지 기다린 뒤, sandbox의 ${file} 파일을 새로 만들고 \`${s.line("crash")}\` 한 줄만 작성합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`);
      const running = await s.until(work, result => result.delegation?.runs?.find(run => run.status === "running"), "the Worker to start");
      await s.waitFor(() => { try { return readFileSync(join(s.runDir(running.agentId, running.runId), "events.jsonl"), "utf8").includes("time.sleep(150)"); } catch { return false; } },
        "the Worker's wait to start", 300);
      const killed = killRun(s.runState(running.agentId, running.runId));
      s.check("작업자 실행을 강제 종료함", Boolean(killed), killed ?? "격리 정보 없음");
      const ended = await s.waitFor(() => { const state = s.runState(running.agentId, running.runId); return TERMINAL.has(state?.status) && state; }, "the dead Worker to be settled", 600);
      s.check("죽은 작업자 실행이 실패로 정리됨", ["failed", "cancelled"].includes(ended.status), `${ended.status} ${ended.error?.code ?? ""}`);
      const outcome = await work.done;
      s.verifyMessage(outcome, "settled");
      s.reported(outcome.result);
      // The owner may send the failed work to a helper once more; only that new run may have written the file.
      const retry = s.workRunsNaming(file, Date.parse(ended.finishedAt)).at(-1);
      if (retry) {
        s.check("다시 맡긴 작업이 completed로 끝남", retry.state.status === "completed", `${retry.agentId} ${retry.state.status}`);
        s.expectFile(file, [s.line("crash")]);
      } else s.expectAbsent(file);
      const loop = s.loopOf(running.agentId, running.runId);
      s.check("루프가 진행 중으로 남지 않음", loop && loop.status !== "active", `${loop?.status} ${loop?.controlPlaneError?.code ?? ""}`);
      await s.expectTreeRow("crash-tree", ["failed", "completed"]);
    }
  },
  "restart-during-work": {
    summary: "작업자가 일하는 동안 확장 호스트를 재시작해도 결과가 맡긴 세션에 보고된다",
    async run(s) {
      const file = s.file("restart");
      const work = s.start(`${s.tag}: 작업자에게 맡겨 주세요. 작업자는 셸에서 \`python3 -c "import time; time.sleep(120)"\`을 포그라운드로 실행해 끝날 때까지 기다린 뒤, sandbox의 ${file} 파일을 새로 만들고 \`${s.line("restart")}\` 한 줄만 작성합니다. 다른 파일은 수정하지 말고 커밋하지 마세요.`,
        { interruptible: true });
      const running = await s.until(work, result => result.delegation?.runs?.find(run => run.status === "running"), "the Worker to start");
      const reload = await chat(["reload"]).done;
      s.check("확장 호스트 재시작", reload.code === 0, reload.stderr.trim());
      const outcome = await work.done;
      s.check("재시작으로 끊긴 테스트가 중단됨으로 표시됨", outcome.result?.interrupted === true, outcome.result?.error ?? "");
      const worker = await s.waitFor(() => { const state = s.runState(running.agentId, running.runId); return TERMINAL.has(state?.status) && state; }, "the Worker to finish", 600);
      s.check("작업자가 재시작과 무관하게 끝남", worker.status === "completed", worker.status);
      s.expectFile(file, [s.line("restart")]);
      // The report is delivered by the restarted host to the session that dispatched the work.
      const report = await s.waitFor(() => this.reportRun(s, Date.parse(worker.finishedAt)), "the report to the dispatching session", 600);
      s.check("재시작 뒤 결과 보고가 맡긴 세션에 전달됨", report.state.agentId === s.runState(running.agentId, running.runId)?.parentAgentId, `${report.state.agentId} ${report.state.runId}`);
      const done = await s.waitFor(() => { const state = s.runState(report.state.agentId, report.state.runId); return TERMINAL.has(state?.status) && state; }, "the report to finish", 600);
      s.check("재시작 뒤 결과 보고 completed", done.status === "completed", done.status);
    },
    /** An owner run of this chat that started after the given time and carries a background report. */
    reportRun(s, after) {
      for (const agentId of readdirSync(s.project.agents).filter(name => name === s.primary || name.startsWith(`${s.primary}-c`))) {
        let runs;
        try { runs = readdirSync(join(s.project.agents, agentId, "runs")); } catch { continue; }
        for (const runId of runs) {
          const state = s.runState(agentId, runId);
          if (!state || !(Date.parse(state.startedAt ?? state.acceptedAt ?? "") >= after)) continue;
          let request;
          try { request = readFileSync(join(s.runDir(agentId, runId), "request.md"), "utf8").split("\n")[0]; } catch { continue; }
          if (RAW_NOTIFICATION.test(request)) return { state };
        }
      }
      return undefined;
    }
  }
};

/** Screen-level checks over the timeline items the scenario added: no leaked guidance, raw reports or failure notices. */
function verifyTimeline(s, before, timeline) {
  const key = item => item.id ?? JSON.stringify(item);
  const added = timeline.filter(item => !before.has(key(item)));
  const leaks = added.filter(item => item.type === "user" && typeof item.text === "string" && GUIDANCE.test(item.text));
  s.check("내부 지시문이 사용자 메시지로 보이지 않음", !leaks.length, leaks.map(item => item.id).join(", "));
  const raw = added.filter(item => RAW_NOTIFICATION.test(item.text ?? "") || (item.presentation?.runs ?? []).some(run => RAW_NOTIFICATION.test(run.request ?? "")));
  s.check("작업 결과 보고 원문이 화면에 보이지 않음", !raw.length, raw.map(item => item.id).join(", "));
  // Answers read in the order they were given: a run ID carries its start time (observed 2026-10-18: an acceptance
  // rewritten after the work report moved below it, so the chat ended on "still running").
  const started = item => /^run-(\d{8}T\d+)/.exec(item.runId ?? "")?.[1];
  const answers = added.filter(item => item.type === "assistant" && item.phase !== "commentary" && started(item));
  const reversed = answers.filter((item, index) => index && started(item) < started(answers[index - 1]));
  s.check("답변이 주고받은 순서대로 보임", !reversed.length, reversed.map(item => item.runId).join(", "));
  const notices = added.filter(item => item.type === "notice" && FAILURE_NOTICE.test(item.text ?? ""));
  s.check("실행 실패 알림 없음", !notices.length, notices.map(item => item.text.split("\n")[0]).join(" / "));
  return added.length;
}

async function snapshot() {
  const outcome = await chat(["snapshot"]).done;
  if (outcome.result?.status !== "settled") throw new Error(`snapshot failed: ${outcome.result?.error ?? outcome.stderr.trim()}`);
  return outcome.result;
}

const LEASE = () => join(BRIDGE, "lease.json");
let lease;
/** Waits for another holder's lease to end, then holds the sandbox for this run (renewed per scenario). */
async function acquireLease(owner, purpose) {
  const mine = { schemaVersion: 1, owner, purpose, pid: process.pid };
  for (let announced = false; ; await delay(5000)) {
    // Exclusive creation: two runs that both find the sandbox free cannot both take it.
    try {
      writeFileSync(LEASE(), JSON.stringify({ ...mine, until: new Date(Date.now() + 45 * 60_000).toISOString() }), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) { if (error?.code !== "EEXIST") throw error; }
    let current;
    try { current = readJson(LEASE()); } catch { continue; } // being written by its holder
    let alive;
    try { process.kill(current.pid, 0); alive = true; } catch { alive = false; }
    if (!alive || !(Date.parse(current.until) > Date.now())) {
      // A crashed or expired holder: remove exactly that lease, then race for it again through the exclusive create.
      try { if (readJson(LEASE()).owner === current.owner) rmSync(LEASE(), { force: true }); } catch { /* gone or replaced */ }
      continue;
    }
    if (!announced) { console.log(`waiting for ${current.purpose} to end (until ${current.until})`); announced = true; }
  }
  lease = mine;
  process.env.AF_DEBUG_LEASE = owner;
  await renewLease();
  const release = () => { try { if (readJson(LEASE()).owner === owner) rmSync(LEASE(), { force: true }); } catch { /* already gone */ } };
  process.on("exit", release);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { release(); process.exit(130); });
}
async function renewLease() {
  if (!lease) return;
  const path = LEASE();
  await writeFile(`${path}.tmp`, JSON.stringify({ ...lease, until: new Date(Date.now() + 45 * 60_000).toISOString() }), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

/** The chat once it is idle: no run, queue or pending message (a report of earlier work may still be running). */
async function idleSnapshot() {
  for (const end = Date.now() + 15 * 60_000; ; await delay(10_000)) {
    const current = await snapshot();
    const activity = current.activity;
    if (current.chat?.agentId && activity && !activity.running && !activity.queued && !activity.pending) return current;
    if (Date.now() > end) throw new Error(`The chat stayed busy for 15 minutes (${JSON.stringify(activity)})`);
    console.log("  waiting for the chat to become idle");
  }
}

/** Runs this scenario run started that have not ended, in any session of the project (owner or helper). */
function openRuns(agents, since) {
  const open = [];
  for (const agentId of readdirSync(agents)) {
    let runs; try { runs = readdirSync(join(agents, agentId, "runs")); } catch { continue; }
    for (const runId of runs) {
      let state; try { state = readJson(join(agents, agentId, "runs", runId, "state.json")); } catch { continue; }
      if (Date.parse(state.acceptedAt ?? "") >= since && !TERMINAL.has(state.status)) open.push(`${agentId}/${runId}`);
    }
  }
  return open;
}

/**
 * Work the run started can outlive its scenario: a restart interrupts the bridge, not the owner, which may still
 * revise and re-run a task after the scenario cleaned up (observed 2026-10-18: interrupted alignment attempts left
 * their file). The run's end waits until nothing it started is still running, twice in a row, then removes every
 * file named for this run that Git does not track.
 */
/** Waits until nothing started since `started` still runs and the chat is idle, twice in a row; false after 20 minutes. */
async function quiet(started) {
  const initial = await idleSnapshot();
  const project = locateProject(initial.chat.agentId);
  for (let calm = 0, end = Date.now() + 20 * 60_000; calm < 2; ) {
    if (Date.now() > end) return { project, quiet: false };
    await delay(15_000);
    const busy = openRuns(project.agents, started);
    const idle = !busy.length && (await snapshot().then(current => !current.activity?.running && !current.activity?.queued && !current.activity?.pending, () => false));
    calm = idle ? calm + 1 : 0;
    if (!idle) console.log(`  waiting for this run's work to end${busy.length ? ` (${busy.join(", ")})` : ""}`);
  }
  return { project, quiet: true };
}

async function sweep(run, started) {
  const { project, quiet: calm } = await quiet(started);
  if (!calm) { console.log("  work of this run still runs after 20 minutes; its files are kept"); return []; }
  if (options.keep) return [];
  const directory = join(project.root, OUTPUT_DIR);
  const tracked = new Set(execFileSync("git", ["-C", project.root, "ls-files", "-z", "--", OUTPUT_DIR]).toString("utf8").split("\0").filter(Boolean));
  const removed = [];
  for (const name of readdirSync(directory)) {
    const path = `${OUTPUT_DIR}/${name}`;
    if (!name.startsWith(`scenario-${run}-`) || tracked.has(path)) continue;
    await rm(join(directory, name));
    removed.push(path);
  }
  return removed;
}

/** One attempt of one scenario: its steps, then the screen, tab, capture and sandbox checks, then its file cleanup. */
async function runScenario(name, attemptRun, run) {
  const started = Date.now();
  const initial = await idleSnapshot();
  const primary = initial.chat.agentId;
  const project = locateProject(primary);
  const s = new Scenario(attemptRun, name, project, primary);
  const before = sandboxState(project.root);
  const timeline = new Set((initial.snapshot?.timeline ?? []).map(item => item.id ?? JSON.stringify(item)));
  try { await SCENARIOS[name].run.call(SCENARIOS[name], s); }
  catch (error) { s.check("시나리오 진행", false, error instanceof Error ? error.message : String(error)); }
  if (s.interrupted) {
    // Work the interrupted attempt delegated still runs; its files must land before they are judged and removed.
    for (const run of s.outcomes.flatMap(outcome => outcome.result?.delegation?.runs ?? [])) {
      await s.waitFor(() => TERMINAL.has(s.runState(run.agentId, run.runId)?.status), `${run.agentId} to finish`, 900).catch(() => undefined);
    }
  }
  // The chat's final screen: its added rows, a screenshot and one tab.
  try {
    const final = await snapshot();
    verifyTimeline(s, timeline, final.snapshot?.timeline ?? []);
    const tabs = (await chat(["status"]).done).stdout.match(/tabs (\d+)/)?.[1];
    s.check("담당자 탭 1개", tabs === "1", `tabs ${tabs}`);
  } catch (error) { s.check("화면 확인", false, error instanceof Error ? error.message : String(error)); }
  const png = join(BRIDGE, "traces", `scenario-${attemptRun}-${name}.png`);
  const capture = await chat(["capture", "--wait-sec", "60", "--out", png]).done;
  if (capture.code === 0) s.note(`화면 캡처 ${png}`); else s.note(`화면 캡처 실패: ${(capture.stderr || capture.stdout).trim().split("\n").at(-1)}`);
  // Sandbox: only the scenario's own files may change; Git history stays as it was.
  const after = sandboxState(project.root);
  s.check("커밋 없음", after.head === before.head, `${before.head.slice(0, 8)} → ${after.head.slice(0, 8)}`);
  const changed = changedPaths(before, after);
  const owned = changed.filter(path => RUNTIME_OWNED.some(prefix => path.startsWith(prefix)));
  // Files of this run's earlier, interrupted attempts are theirs; the end-of-run sweep removes them.
  const earlier = changed.filter(path => !s.files.has(path) && basename(path).startsWith(`scenario-${run}-`));
  const unexpected = changed.filter(path => !s.files.has(path) && !owned.includes(path) && !earlier.includes(path));
  s.check("맡긴 파일 외 변경 없음", !unexpected.length, unexpected.join(", "));
  if (earlier.length) s.note(`이전 시도가 남긴 파일: ${earlier.join(", ")}`);
  if (owned.length) s.note(`런타임 교훈 기록 변경: ${owned.join(", ")}`);
  if (!options.keep) {
    for (const path of s.files) {
      // Only files this run created: absent before, named for this run, inside the scenario directory.
      if (before.paths.has(path) || !basename(path).startsWith(`scenario-${run}-`) || !existsSync(join(project.root, path))) continue;
      await rm(join(project.root, path));
    }
  }
  const passed = s.checks.every(check => check.ok);
  const seconds = Math.round((Date.now() - started) / 1000);
  if (!s.interrupted) console.log(`  ${passed ? "PASS" : "FAIL"} ${name} (${seconds} s)`);
  return { name, summary: SCENARIOS[name].summary, passed, interrupted: s.interrupted, seconds, startedAt: new Date(started).toISOString(),
    checks: s.checks, notes: s.notes, tests: s.tests, files: [...s.files], changed, kept: options.keep };
}

async function main() {
  if (command === "list" || !command) {
    for (const [name, scenario] of Object.entries(SCENARIOS)) console.log(`${name.padEnd(24)} ${scenario.extended ? "[extended] " : ""}${scenario.summary}`);
    if (!command) console.log("\nnode tests/system/debug-scenario.mjs run all | extended | <name> ... [--keep]");
    return 0;
  }
  if (command !== "run") throw new Error("usage: debug-scenario.mjs list | run all | <name> ... [--keep]");
  if (!BRIDGE) throw new Error(SELECTED.error);
  // "all" is the regular suite; "extended" adds the slower provider and role scenarios, also selectable by name.
  const group = name => name === "all" ? Object.keys(SCENARIOS).filter(key => !SCENARIOS[key].extended)
    : name === "extended" ? Object.keys(SCENARIOS).filter(key => SCENARIOS[key].extended) : [name];
  const selected = [...new Set(names.flatMap(group))];
  const unknown = selected.filter(name => !SCENARIOS[name]);
  if (!selected.length || unknown.length) throw new Error(`Unknown or missing scenarios: ${unknown.join(", ") || "(none)"}. Use list.`);
  const run = `${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}-${randomBytes(2).toString("hex")}`;
  await acquireLease(run, `scenario run ${run} (${selected.join(", ")})`);
  const report = { schemaVersion: 1, run, startedAt: new Date().toISOString(), scenarios: [] };
  const reportPath = join(BRIDGE, "traces", `scenario-${run}.json`);
  console.log(`scenario run ${run} → ${reportPath}`);
  for (const name of selected) {
    console.log(`\n▶ ${name} — ${SCENARIOS[name].summary}`);
    // An outside restart interrupts a scenario without saying anything about it; it is run once more.
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      await renewLease();
      const record = await runScenario(name, attempt === 1 ? run : `${run}-r${attempt}`, run);
      record.attempt = attempt;
      report.scenarios.push(record);
      await writeFile(reportPath, JSON.stringify(report, null, 1), { mode: 0o600 });
      if (!record.interrupted) break;
      console.log(`  INTERRUPTED ${name}: the sandbox host restarted from outside${attempt < ATTEMPTS ? "; running it again" : ""}`);
      // The interrupted attempt's owner and helpers keep working; the next attempt starts after them
      // (observed 2026-10-18: an interrupted stop attempt's Worker wrote its file during the retry).
      if (attempt < ATTEMPTS) await quiet(Date.parse(record.startedAt));
    }
  }
  const leftovers = await sweep(run, Date.parse(report.startedAt));
  if (leftovers.length) console.log(`  removed files this run's work wrote after its scenario ended: ${leftovers.join(", ")}`);
  report.lateFiles = leftovers;
  report.finishedAt = new Date().toISOString();
  const final = report.scenarios.filter((scenario, index, all) => !all.slice(index + 1).some(later => later.name === scenario.name));
  report.passed = final.every(scenario => scenario.passed && !scenario.interrupted);
  await writeFile(reportPath, JSON.stringify(report, null, 1), { mode: 0o600 });
  console.log(`\n${report.scenarios.map(scenario => `${scenario.interrupted ? "INTERRUPTED" : scenario.passed ? "PASS" : "FAIL"} ${scenario.name}${scenario.attempt > 1 ? ` (attempt ${scenario.attempt})` : ""}`).join("\n")}\nreport ${reportPath}`);
  return report.passed ? 0 : 1;
}

main().then(code => process.exit(code), error => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
