#!/usr/bin/env node
/**
 * Performance baseline of the extension's direct runtime reads (refactoring unit P8; docs/skills/
 * design-plugin-extension-boundary, "알림과 성능"). E3 and E11 measure the screen snapshot reads with the same input.
 *
 *   node tests/system/screen-baseline.mjs [--runs 274] [--events 300] [--interval 20] [--checks 5]
 *
 * Input (generated in a disposable runtime home, nothing is written in the workspace):
 * - one Main agent with --runs runs created by the plugin runtime (the largest real agent had 274), the last one
 *   running, and a writer process appending --events streamed deltas every --interval ms to its events.jsonl;
 * - B6, run tracking: the extension's AgentFactoryClient.updates() polled with SC:pollUntilTerminal's cadence
 *   (60 ms while text streams, 250 ms otherwise), then an idle period with no new events;
 * - the 2-second queue check: AgentFactoryClient.messageAcceptances() for a message no run accepted yet (the
 *   webview's pending-queue timer calls it every 2 s while a sent message waits for its run).
 * Metrics: event write → host observation latency (the webview post follows in the same tick), host CPU time and
 * read syscalls (/proc/self/io syscr, Linux) of this process. Prints one JSON document.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? Number(process.argv[index + 1]) : fallback;
};
const RUNS = option('runs', 274), EVENTS = option('events', 300), INTERVAL = option('interval', 20), CHECKS = option('checks', 5);
const IDLE_MS = 5000;

const base = mkdtempSync(join(tmpdir(), 'af-screen-baseline-'));
for (const key of Object.keys(process.env)) if (key.startsWith('AGENT_FACTORY_')) delete process.env[key];
process.env.AGENT_FACTORY_HOME = join(base, 'home');
process.env.AGENT_FACTORY_EXECUTION_POLICY = JSON.stringify({ schemaVersion: 1, sandboxPolicy: { type: 'danger-full-access', network_access: true }, approvalPolicy: 'never' });
const project = join(base, 'project');
const execPath = join(ROOT, 'plugin/scripts/exec.py');

const maker = `
import importlib.util, json, sys
from pathlib import Path
project = Path(sys.argv[1]); project.mkdir()
spec = importlib.util.spec_from_file_location('exec', sys.argv[2])
runtime = importlib.util.module_from_spec(spec); spec.loader.exec_module(runtime)
binding = runtime.runtime_paths.resolve(project, create=True)
agent = Path(binding['agentsRoot']) / 'main-bench'
(agent / 'runs').mkdir(parents=True)
runtime.atomic_write_json(agent / 'session.json', {'agentId': 'main-bench', 'role': 'main', 'provider': 'codex',
                                                   'projectRoot': str(project), 'sessionId': 'thread-bench'})
count = int(sys.argv[3]); last = None
for index in range(count):
    request = (f'[Message reference: msg-{index:04d}; receivedAt: 2026-12-01T00:00:00Z]\\n' + 'request text ' * 150).encode()
    prepared = runtime.create_run(project_root=project, agent_id='main-bench', actor='human', request=request,
                                  session={'role': 'main', 'maxAttempts': 1})
    path = Path(prepared['statePath'])
    if index < count - 1:
        runtime.atomic_write(path.parent / 'result.md', b'answer\\n')
        runtime.mark_terminal(path, 'completed')
    last = path.parent
print(json.dumps({'runId': last.name, 'events': str(last / 'events.jsonl')}))
`;
const made = spawnSync('python3', ['-c', maker, project, execPath, String(RUNS)], { encoding: 'utf8', env: process.env });
if (made.status !== 0) throw new Error(made.stderr);
const { runId, events: eventsPath } = JSON.parse(made.stdout.trim().split('\n').pop());

const { importTypeScript } = await import(join(ROOT, 'extension/tests/support/import-typescript.mjs'));
const { AgentFactoryClient } = await importTypeScript('src/infrastructure/agent-factory/runtime/agent-client.ts');
const client = new AgentFactoryClient(execPath, project, 'python3');

function io() {
  const text = readFileSync('/proc/self/io', 'utf8');
  return Object.fromEntries(text.trim().split('\n').map(line => { const [k, v] = line.split(':'); return [k, Number(v)]; }));
}
const sleep = ms => new Promise(done => setTimeout(done, ms));
const percentile = (values, p) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]; };
function window(start) {
  const cpu = process.cpuUsage(start.cpu), now = io();
  const seconds = (performance.now() - start.at) / 1000;
  return { seconds: +seconds.toFixed(2), cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(1),
    cpuMsPerSecond: +(((cpu.user + cpu.system) / 1000) / seconds).toFixed(1),
    readSyscalls: now.syscr - start.io.syscr, readSyscallsPerSecond: +((now.syscr - start.io.syscr) / seconds).toFixed(1),
    bytesRead: now.rchar - start.io.rchar };
}
const begin = () => ({ cpu: process.cpuUsage(), io: io(), at: performance.now() });

// Warm the client (location and the first page of the log) before measuring.
let cursor = (await client.updates('main-bench', runId, 0)).cursor;

// B6 while text streams: a writer process appends one delta every INTERVAL ms.
const writer = spawn(process.execPath, ['-e', `
const { appendFileSync } = require('node:fs');
let index = 0;
const timer = setInterval(() => {
  appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ type: 'native.delta', stream: 'final', id: 'm1', text: '@t=' + Date.now() + ';' }) + '\\n');
  if (++index >= ${EVENTS}) { clearInterval(timer); process.exit(0); }
}, ${INTERVAL});`]);
const writerDone = new Promise(done => writer.on('exit', done));
let finished = false;
void writerDone.then(() => { finished = true; });
const latencies = [];
let polls = 0;
const streaming = begin();
for (;;) {
  const updates = await client.updates('main-bench', runId, cursor);
  polls++;
  const observed = Date.now();
  cursor = updates.cursor;
  let text = false;
  for (const update of updates.updates) {
    if (update.kind !== 'delta') continue;
    text = true;
    for (const match of update.text.matchAll(/@t=(\d+);/g)) latencies.push(observed - Number(match[1]));
  }
  if (finished && latencies.length >= EVENTS) break;
  await sleep(text ? 60 : 250);
}
const streamingWindow = { ...window(streaming), polls };

// B6 with nothing new: the 250 ms cadence of a running agent that is silent.
const idle = begin();
let idlePolls = 0;
while (performance.now() - idle.at < IDLE_MS) {
  cursor = (await client.updates('main-bench', runId, cursor)).cursor;
  idlePolls++;
  await sleep(250);
}
const idleWindow = { ...window(idle), polls: idlePolls };

// The 2-second queue check for a message no run has accepted.
const checks = [];
for (let index = 0; index < CHECKS; index++) {
  const start = begin();
  const found = await client.messageAcceptances(['msg-not-accepted'], 'main-bench');
  if (Object.keys(found).length) throw new Error('unexpected acceptance');
  checks.push({ ms: +(performance.now() - start.at).toFixed(1), ...window(start) });
}

rmSync(base, { recursive: true, force: true });
console.log(JSON.stringify({
  schemaVersion: 1, kind: 'screen-baseline', measuredAt: new Date().toISOString(), node: process.version,
  input: { runs: RUNS, events: EVENTS, intervalMs: INTERVAL, idleMs: IDLE_MS, checks: CHECKS },
  b6Streaming: { latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), max: Math.max(...latencies) },
    events: latencies.length, ...streamingWindow },
  b6Idle: idleWindow,
  queueCheck: { msMedian: percentile(checks.map(c => c.ms), 0.5), msMax: Math.max(...checks.map(c => c.ms)),
    cpuMsMedian: percentile(checks.map(c => c.cpuMs), 0.5), readSyscallsMedian: percentile(checks.map(c => c.readSyscalls), 0.5),
    bytesReadMedian: percentile(checks.map(c => c.bytesRead), 0.5) }
}, null, 1));
