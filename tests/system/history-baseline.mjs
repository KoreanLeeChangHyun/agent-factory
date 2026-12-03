#!/usr/bin/env node
/**
 * Performance of the extension's conversation-history reads (refactoring unit E4; same pattern as
 * screen-baseline.mjs). Run it before and after a change with the same input and compare.
 *
 *   node tests/system/history-baseline.mjs [--runs 274] [--archived 100] [--repeat 5]
 *
 * Input (generated in a disposable runtime home, nothing is written in the workspace): one Main agent with --runs
 * finished runs created by the plugin runtime (the largest real agent had 274). The first --archived runs belong to
 * an earlier conversation; every 10th run has an interview question and every 25th a generated image.
 * Reads, through the extension's AgentFactoryClient:
 * - panelPage: history(agent, { limit: 50 }) — opening a chat panel (CPM, chat-panels conversation.read);
 * - restoreAll: history(agent) — the session controller's restore of the whole current conversation;
 * - archivedPage: history(agent, { limit: 50, conversationId }) — reading an earlier conversation;
 * - conversations: conversations(agent) — the earlier conversations list.
 * Then one more run finishes (written by the plugin runtime and published as the run worker does): the publish time and
 * the panel read after it (panelPageAfterRun).
 * Metrics per read (median of --repeat, and the first read of the run): wall time, host CPU, CPU of waited child processes (/proc/self/stat
 * cutime+cstime, Linux), read syscalls and bytes read of this process. `digest` hashes the returned messages, so
 * before and after must print the same value for the same input.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? Number(process.argv[index + 1]) : fallback;
};
const RUNS = option('runs', 274), ARCHIVED = option('archived', 100), REPEAT = option('repeat', 5);

const base = mkdtempSync(join(tmpdir(), 'af-history-baseline-'));
for (const key of Object.keys(process.env)) if (key.startsWith('AGENT_FACTORY_')) delete process.env[key];
process.env.AGENT_FACTORY_HOME = join(base, 'home');
process.env.AGENT_FACTORY_EXECUTION_POLICY = JSON.stringify({ schemaVersion: 1, sandboxPolicy: { type: 'danger-full-access', network_access: true }, approvalPolicy: 'never' });
const project = join(base, 'project');
const execPath = join(ROOT, 'plugin/scripts/exec.py');

const maker = `
import base64, importlib.util, json, sys
from pathlib import Path
project = Path(sys.argv[1]); project.mkdir()
spec = importlib.util.spec_from_file_location('exec', sys.argv[2])
runtime = importlib.util.module_from_spec(spec); spec.loader.exec_module(runtime)
binding = runtime.runtime_paths.resolve(project, create=True)
agent = Path(binding['agentsRoot']) / 'main-bench'
(agent / 'runs').mkdir(parents=True)
session = {'agentId': 'main-bench', 'role': 'main', 'provider': 'codex', 'projectRoot': str(project),
           'sessionId': 'thread-bench', 'conversationId': 'conversation-old'}
runtime.atomic_write_json(agent / 'session.json', session)
count, archived = int(sys.argv[3]), int(sys.argv[4])
png = base64.b64encode(bytes([137, 80, 78, 71, 13, 10, 26, 10]) + b'\\0' * 2048).decode()
question = {'id': 'q-1', 'current': 1, 'total': 1, 'text': 'Which one?', 'yesNo': False, 'options': [
    {'value': 'a', 'label': 'A', 'pros': 'fast', 'cons': 'small'}, {'value': 'b', 'label': 'B', 'pros': 'big', 'cons': 'slow'}]}
for index in range(count):
    if index == archived:
        session['conversationId'] = 'conversation-current'
        runtime.atomic_write_json(agent / 'session.json', session)
    request = (f'[Message reference: msg-{index:04d}; receivedAt: 2026-12-01T00:00:00Z]\\n' + 'request text ' * 150).encode()
    prepared = runtime.create_run(project_root=project, agent_id='main-bench', actor='human', request=request,
                                  session={'role': 'main', 'maxAttempts': 1, 'conversationId': session['conversationId']})
    path = Path(prepared['statePath'])
    events = [{'type': 'native.delta', 'stream': 'final', 'id': 'm1', 'text': 'answer ' * 40}] * 20
    if index % 10 == 0:
        events.append({'type': 'interview.question', 'question': question})
    if index % 25 == 0:
        events.append({'type': 'item.completed', 'item': {'id': f'img-{index}', 'type': 'imageGeneration', 'result': png}})
    with open(path.parent / 'events.jsonl', 'a', encoding='utf-8') as handle:
        for event in events:
            handle.write(json.dumps(event) + '\\n')
    runtime.atomic_write(path.parent / 'result.md', ('answer ' * 200 + '\\n').encode())
    runtime.mark_terminal(path, 'completed')
print(json.dumps({'ok': True}))
`;
const made = spawnSync('python3', ['-c', maker, project, execPath, String(RUNS), String(ARCHIVED)], { encoding: 'utf8', env: process.env });
if (made.status !== 0) throw new Error(made.stderr);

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
// Run ids and timestamps come from the clock; number them in order of appearance so equal content hashes equally.
function digest(value) {
  const names = new Map();
  const text = JSON.stringify(value).replace(/run-\d{8}T\d{6}\d*Z-[0-9a-f]+/g, id => {
    if (!names.has(id)) names.set(id, `run-${names.size}`);
    return names.get(id);
  }).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, 'TIME');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

async function measure(read) {
  const samples = [];
  let result;
  for (let index = 0; index < REPEAT; index++) {
    const cpu = process.cpuUsage(), before = io(), child = childCpuMs(), at = performance.now();
    result = await read();
    const ms = performance.now() - at, used = process.cpuUsage(cpu), after = io();
    samples.push({ ms, cpuMs: (used.user + used.system) / 1000, childCpuMs: childCpuMs() - child,
      readSyscalls: after.syscr - before.syscr, bytesRead: after.rchar - before.rchar });
  }
  const pick = key => +median(samples.map(sample => sample[key])).toFixed(1);
  return { msMedian: pick('ms'), msMax: +Math.max(...samples.map(sample => sample.ms)).toFixed(1), msFirst: +samples[0].ms.toFixed(1), cpuMsMedian: pick('cpuMs'),
    childCpuMsMedian: pick('childCpuMs'), readSyscallsMedian: pick('readSyscalls'), bytesReadMedian: pick('bytesRead'),
    ...(Array.isArray(result) ? { items: result.length } : { messages: result.messages.length, nextBefore: Boolean(result.nextBefore) }),
    digest: digest(result) };
}

// Warm the client (location, plugin binding) before measuring.
await client.conversations('main-bench');
const results = {
  panelPage: await measure(() => client.history('main-bench', { limit: 50 })),
  restoreAll: await measure(() => client.history('main-bench')),
  archivedPage: await measure(() => client.history('main-bench', { limit: 50, conversationId: 'conversation-old' })),
  conversations: await measure(() => client.conversations('main-bench')),
};

// A run finishes: the runtime writes it and the worker's publish (screen.publish_changes) rewrites the agent snapshot and
// the conversation pages a screen viewed; the next reads take the files as they are and show the new run.
const finisher = `
import importlib.util, json, sys, time
from pathlib import Path
spec = importlib.util.spec_from_file_location('exec', sys.argv[2])
runtime = importlib.util.module_from_spec(spec); spec.loader.exec_module(runtime)
sys.path.insert(0, str(Path(sys.argv[2]).parents[1] / 'runtime'))
from screen import publish
project = Path(sys.argv[1])
prepared = runtime.create_run(project_root=project, agent_id='main-bench', actor='human', request=b'one more request',
                              session={'role': 'main', 'maxAttempts': 1, 'conversationId': 'conversation-current'})
path = Path(prepared['statePath'])
def timed():
    started = time.perf_counter()
    written = publish.publish_changes(project)
    return round((time.perf_counter() - started) * 1000, 1), len(written)
created = timed()
runtime.atomic_write_json(path, {**json.loads(path.read_text()), 'status': 'running', 'activity': {'text': 'reading'}})
progress = timed()
runtime.atomic_write(path.parent / 'result.md', b'one more answer\\n')
runtime.mark_terminal(path, 'completed')
finished = timed()
print(json.dumps({'createdMs': created[0], 'progressMs': progress[0], 'progressWritten': progress[1],
                  'finishedMs': finished[0], 'finishedWritten': finished[1]}))
`;
const finished = spawnSync('python3', ['-c', finisher, project, execPath], { encoding: 'utf8', env: process.env });
if (finished.status !== 0) throw new Error(finished.stderr);
const publishAfterRun = JSON.parse(finished.stdout.trim().split('\n').pop());
const afterRun = await measure(() => client.history('main-bench', { limit: 50 }));
if ((await client.history('main-bench', { limit: 50 })).messages.at(-1)?.text !== 'one more answer\n') throw new Error('the finished run is not shown');

rmSync(base, { recursive: true, force: true });
console.log(JSON.stringify({
  schemaVersion: 1, kind: 'history-baseline', measuredAt: new Date().toISOString(), node: process.version,
  input: { runs: RUNS, archived: ARCHIVED, repeat: REPEAT }, ...results, publishAfterRun, panelPageAfterRun: afterRun
}, null, 1));
