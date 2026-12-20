#!/usr/bin/env node
/**
 * Performance of the extension's open-decision read (refactoring unit E2; same pattern as history-baseline.mjs). Run it
 * before and after a change with the same input and compare.
 *
 *   node tests/system/decision-baseline.mjs [--runs 274] [--repeat 5]
 *
 * Input (generated in a disposable runtime home, nothing is written in the workspace): one Main agent with --runs runs
 * created by the plugin runtime (the largest real agent had 274); the last one ended needing an approval decision.
 * Reads, through the extension's AgentFactoryClient, `pendingDecision(agent)`: the session controller's read when a
 * chat reconnects and, after unit E2, when a run ends needing a decision.
 * - unpublished: the runtime wrote the runs and nothing published the screen snapshots yet (change marks pending);
 * - published: after the plugin published them (screen.publish_changes, as the run worker does);
 * - afterResult: unpublished, then `result(agent, run)` as the session controller calls it when the run ends (the
 *   `exec.py result` command publishes pending changes when it exits); only the decision read is timed.
 * Metrics per read (median of --repeat, and the first read): wall time, host CPU, CPU of waited child processes,
 * read syscalls and bytes read of this process. `result` is the returned decision with its run id numbered, so before
 * and after must show the same run.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? Number(process.argv[index + 1]) : fallback;
};
const RUNS = option('runs', 274), REPEAT = option('repeat', 5);

const base = mkdtempSync(join(tmpdir(), 'af-decision-baseline-'));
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
session = {'agentId': 'main-bench', 'role': 'main', 'provider': 'codex', 'projectRoot': str(project),
           'sessionId': 'thread-bench', 'conversationId': 'conversation-current'}
runtime.atomic_write_json(agent / 'session.json', session)
count = int(sys.argv[3])
for index in range(count):
    request = (f'[Message reference: msg-{index:04d}; receivedAt: 2026-12-01T00:00:00Z]\\n' + 'request text ' * 150).encode()
    prepared = runtime.create_run(project_root=project, agent_id='main-bench', actor='human', request=request,
                                  session={'role': 'main', 'maxAttempts': 1, 'conversationId': session['conversationId']})
    path = Path(prepared['statePath'])
    runtime.atomic_write(path.parent / 'result.md', ('answer ' * 200 + '\\n').encode())
    last = index == count - 1
    runtime.mark_terminal(path, 'needs-human-decision' if last else 'completed')
    if last:
        runtime.atomic_write_json(path, {**json.loads(path.read_text()), 'decisionKind': 'approval'})
print(json.dumps({'ok': True, 'last': path.parent.name}))
`;
const made = spawnSync('python3', ['-c', maker, project, execPath, String(RUNS)], { encoding: 'utf8', env: process.env });
if (made.status !== 0) throw new Error(made.stderr);
const lastRun = JSON.parse(made.stdout.trim().split('\n').pop()).last;

const { importTypeScript } = await import(join(ROOT, 'extension/tests/support/import-typescript.mjs'));
const { AgentFactoryClient } = await importTypeScript('src/infrastructure/agent-factory/runtime/client/agent-client.ts');
const client = new AgentFactoryClient(execPath, project, 'python3');

function io() {
  const text = readFileSync('/proc/self/io', 'utf8');
  return Object.fromEntries(text.trim().split('\n').map(line => { const [k, v] = line.split(':'); return [k, Number(v)]; }));
}
const TICK_MS = 10; // USER_HZ 100 on Linux
function childCpuMs() {
  const fields = readFileSync('/proc/self/stat', 'utf8').split(') ').pop().split(' ');
  return (Number(fields[13]) + Number(fields[14])) * TICK_MS; // cutime, cstime
}
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const shown = result => result ? { ...result, runId: result.runId.replace(/^run-\d{8}T\d{6}\d*Z-[0-9a-f]+$/, 'run-last') } : null;

async function measure(read, prepare) {
  const samples = [];
  let result;
  for (let index = 0; index < REPEAT; index++) {
    if (prepare) await prepare();
    const cpu = process.cpuUsage(), before = io(), child = childCpuMs(), at = performance.now();
    result = await read();
    const ms = performance.now() - at, used = process.cpuUsage(cpu), after = io();
    samples.push({ ms, cpuMs: (used.user + used.system) / 1000, childCpuMs: childCpuMs() - child,
      readSyscalls: after.syscr - before.syscr, bytesRead: after.rchar - before.rchar });
  }
  const pick = key => +median(samples.map(sample => sample[key])).toFixed(1);
  return { msMedian: pick('ms'), msMax: +Math.max(...samples.map(sample => sample.ms)).toFixed(1), msFirst: +samples[0].ms.toFixed(1),
    cpuMsMedian: pick('cpuMs'), childCpuMsMedian: pick('childCpuMs'), readSyscallsMedian: pick('readSyscalls'),
    bytesReadMedian: pick('bytesRead'), result: shown(result) };
}

// A state write leaves the agent's change mark until the plugin publishes it (what a run's end looks like to a screen).
const touch = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('exec', sys.argv[2])
runtime = importlib.util.module_from_spec(spec); spec.loader.exec_module(runtime)
binding = runtime.runtime_paths.resolve(Path(sys.argv[1]))
runs = sorted((Path(binding['agentsRoot']) / 'main-bench' / 'runs').iterdir())
path = runs[-1] / 'state.json'
runtime.atomic_write_json(path, json.loads(path.read_text()))
`;
const unpublish = () => {
  const done = spawnSync('python3', ['-c', touch, project, execPath], { encoding: 'utf8', env: process.env });
  if (done.status !== 0) throw new Error(done.stderr);
};
const publisher = `
import sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[2]).parents[1] / 'runtime'))
from screen import publish
publish.publish_changes(Path(sys.argv[1]))
`;
const publish = () => {
  const done = spawnSync('python3', ['-c', publisher, project, execPath], { encoding: 'utf8', env: process.env });
  if (done.status !== 0) throw new Error(done.stderr);
};

// Warm the client (location, plugin binding) before measuring.
await client.conversations('main-bench');
const results = {
  unpublished: await measure(() => client.pendingDecision('main-bench'), unpublish),
  published: await measure(() => client.pendingDecision('main-bench'), publish),
  afterResult: await measure(() => client.pendingDecision('main-bench'), async () => { unpublish(); await client.result('main-bench', lastRun); }),
};

rmSync(base, { recursive: true, force: true });
console.log(JSON.stringify({
  schemaVersion: 1, kind: 'decision-baseline', measuredAt: new Date().toISOString(), node: process.version,
  input: { runs: RUNS, repeat: REPEAT }, ...results
}, null, 1));
