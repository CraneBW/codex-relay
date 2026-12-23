import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WorkerClient } from '../src/worker-client.mjs';

// Keep nested Unix socket paths short on macOS, where TMPDIR can already be long.
const base = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-supervisor-')));

// paths.mjs resolves the socket directory at import time, so configure it before loading the modules.
process.env.CODEX_RELAY_SOCKET_DIR = join(base, 'socket');
mkdirSync(process.env.CODEX_RELAY_SOCKET_DIR, { mode: 0o700 });
writeFileSync(join(process.env.CODEX_RELAY_SOCKET_DIR, 'context.key'), 'k'.repeat(32), { mode: 0o600 });
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const { sign, signAdoption, signConversationAdoption } = await import('../src/context.mjs');
const { Store } = await import('../src/store.mjs');
const { Supervisor } = await import('../src/supervisor.mjs');

const origin = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const other = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee';

// Replaces the Codex process with a recorded run that the test finishes explicitly.
class FakeSupervisor extends Supervisor {
  started = [];
  async execute(t) { this.started.push(t.id); this.runs.set(t.id, {}); }
  finish(id, outcome = 'done') {
    const t = this.store.tasks.get(id);
    this.runs.delete(id);
    t.savedOutcome = { outcome, summary: outcome + ' summary', evidence: 'evidence', next: '' };
    this.settle(t, false);
    this.schedule();
    return t;
  }
}

let fixtureCount = 0;
function fixture(t, { maxConcurrent = 4 } = {}) {
  const dir = join(base, 'case-' + ++fixtureCount);
  const workspace = join(dir, 'ws');
  mkdirSync(join(workspace, 'app', 'src'), { recursive: true });
  mkdirSync(join(workspace, 'docs'), { recursive: true });
  const store = new Store(dir);
  store.maxConcurrent = maxConcurrent;
  const supervisor = new FakeSupervisor(store);
  t.after(() => store.close());
  const context = (caller = origin, roots = [workspace]) => ({ origin: caller, roots, hostProof: sign(caller, roots) });
  let keys = 0;
  const dispatch = (fields = {}, caller = origin) => supervisor.dispatch({ ...context(caller), title: 'T', goal: 'G',
    requestKey: 'k' + ++keys, cwd: workspace, ...fields });
  const control = (id, action, fields = {}, caller = origin) => {
    const task = store.tasks.get(id);
    if (action === 'accept' && task?.status === 'review' && task.kind === 'execution' &&
        caller === task.origin && fields.note?.trim() && fields.expectedNotice === undefined) {
      fields = { ...fields, expectedNotice: task.noticeId };
      supervisor.inspect({ ...context(caller), id, review: true, expectedNotice: fields.expectedNotice });
    }
    return supervisor.control({ ...context(caller), id, action, ...fields });
  };
  const status = id => store.tasks.get(id).status;
  return { store, supervisor, workspace, context, dispatch, control, status };
}

const workerScript = fileURLToPath(new URL('../sidecars/events/worker.mjs', import.meta.url));
const standalone = new URL('./standalone-node.mjs', import.meta.url).href;
function startWorker(t, dir, socketDir, replyRoute = '', env = {}) {
  const child = spawn(process.execPath, ['--import', standalone, workerScript], { stdio:['ignore', 'ignore', 'pipe'],
    env:{ ...process.env, CODEX_RELAY_DATA:dir, CODEX_RELAY_SOCKET_DIR:socketDir, CODEX_RELAY_REPLY_ROUTE:replyRoute, ...env } });
  const exited = once(child, 'exit');
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', part => { errors += part; });
  t.after(async () => { child.kill(); await exited; });
  return { child, exited, errors:() => errors };
}

async function waitForWorkerPath(path, worker) {
  for (let i = 0; i < 300; i++) {
    assert.equal(worker.child.exitCode, null, worker.errors());
    if (existsSync(path)) return;
    await delay(10);
  }
  assert.fail('worker did not create ' + path + ': ' + worker.errors());
}

const send = (socket, ...packets) => socket.write(packets.map(packet => JSON.stringify(packet) + '\n').join(''));

test('board MCP scopes lists, counts and details to the execution host and its directory', async t => {
  const f = fixture(t);
  t.mock.method(f.supervisor, 'schedule', () => {});
  async function archived(host, cwd, executionCwd) {
    const task = await f.dispatch({ ...f.context(origin, ['/tmp']), mode:'read', host, cwd });
    await f.control(task.id, 'cancel');
    if (executionCwd) f.store.persist({ ...f.store.tasks.get(task.id), executionCwd });
    return task.id;
  }
  const local = await archived(null, '/tmp');
  const arch = await archived('arch', '/tmp');
  const child = await archived('arch', '/requested', '/tmp/sub');
  const lab = await archived('lab', '/tmp');
  await archived('arch', '/tmp-sibling');
  const dir = join(f.store.worktreesDir, '..'), socketDir = join(dir, 'ipc');
  const worker = startWorker(t, dir, socketDir);
  await waitForWorkerPath(join(socketDir, 'events.sock'), worker);
  const client = new Client({ name:'board-test', version:'1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command:process.execPath,
    args:[fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env:{ CODEX_RELAY_SOCKET_DIR:socketDir, CODEX_RELAY_DATA:dir } }));
  async function board(args = {}) {
    const reply = await client.callTool({ name:'relay_board_changes', arguments:args });
    assert.ok(!reply.isError, reply.content[0]?.text);
    return reply.structuredContent;
  }
  const all = await board();
  const localCwd = realpathSync('/tmp');
  if (process.platform === 'darwin') assert.equal(localCwd, '/private/tmp');
  const pairs = all.workspaceLocations.map(({ host, cwd }) => [host, cwd]);
  assert.deepEqual(new Set(pairs), new Set([
    [null, localCwd], ['arch', '/tmp'], ['arch', '/tmp/sub'], ['arch', '/tmp-sibling'], ['lab', '/tmp'],
  ]));
  assert.ok(all.workspaces.includes('/requested'));
  for (const [host, ids] of [[null, [local]], ['arch', [arch, child]], ['lab', [lab]]]) {
    const args = { workspace:'/tmp', workspaceHost:host };
    const scoped = await board({ ...args, autoSelect:true });
    assert.deepEqual(new Set(scoped.tasks.map(task => task.id)), new Set(ids));
    assert.equal(scoped.filteredTotal, ids.length);
    assert.equal(scoped.stats.filtered.total, ids.length);
    assert.equal(scoped.stats.global.total, 5);
    assert.ok(ids.includes(scoped.selected.id));
    assert.equal(scoped.selected.host, host);
    const mismatch = host === null ? arch : local;
    for (const hint of [{}, { knownRevision:scoped.revision }]) {
      assert.equal((await board({ ...args, ...hint, selected:mismatch })).selected, null);
    }
  }
  const legacy = await board({ workspace:'/tmp' });
  assert.ok([local, arch, lab].every(id => legacy.tasks.some(task => task.id === id)));
  assert.deepEqual((await board({ workspace:'/requested' })).tasks.map(task => task.id), [child]);
});

test('worker supports shared multiplexing, cancellation, legacy EOF and reconnect after restart', { timeout:8000 }, async t => {
  const { store } = fixture(t);
  const dir = join(store.worktreesDir, '..'), socketDir = join(dir, 'ipc');
  const path = join(socketDir, 'events.sock');
  let worker = startWorker(t, dir, socketDir);
  await waitForWorkerPath(path, worker);
  const raw = net.createConnection(path);
  const lines = createInterface({ input:raw })[Symbol.asyncIterator]();
  t.after(() => raw.destroy());
  await once(raw, 'connect');
  raw.write('{"id":"first","method":"bo');
  raw.write('ard"}\n');
  const first = JSON.parse((await lines.next()).value);
  assert.equal(first.id, 'first');
  const revision = first.result.revision;
  send(raw, { id:'waiting', method:'board', args:{ revision } }, { id:'fast', method:'templates' });
  assert.equal(JSON.parse((await lines.next()).value).id, 'fast');
  send(raw, { id:'waiting', cancel:true });
  await delay(15);
  send(raw, { id:'waiting', method:'v2/board', args:{ summaryOnly:true } });
  assert.deepEqual(JSON.parse((await lines.next()).value), { id:'waiting', result:{ total:0 } });

  const legacy = net.createConnection(path);
  const legacyLines = createInterface({ input:legacy })[Symbol.asyncIterator]();
  t.after(() => legacy.destroy());
  await once(legacy, 'connect');
  send(legacy, { method:'board', args:{ summaryOnly:true } });
  assert.deepEqual(JSON.parse((await legacyLines.next()).value), { result:{ total:0 } });
  assert.equal((await legacyLines.next()).done, true);

  const client = new WorkerClient(path);
  t.after(() => client.close());
  assert.equal((await client.request('board', {})).revision, revision);
  const controller = new AbortController();
  const poll = client.request('board', { revision }, controller.signal);
  assert.ok((await client.request('templates', {})).templates.length);
  controller.abort();
  await assert.rejects(poll, /请求已关闭/);
  const rawClosed = once(raw, 'close');
  worker.child.kill();
  await worker.exited;
  await rawClosed;
  const reopened = startWorker(t, dir, socketDir);
  await waitForWorkerPath(path, reopened);
  assert.notEqual((await client.request('board', {})).revision, revision);
});

test('worker serves inspect while Git creates a worktree and waits before takeover', { timeout:10000 }, async t => {
  const { store, workspace } = fixture(t);
  const dir = join(store.worktreesDir, '..'), socketDir = join(dir, 'ipc');
  const bin = join(dir, 'bin'), entered = join(dir, 'entered'), release = join(dir, 'release');
  const codexStarted = join(dir, 'codex-started'), fakeCodex = join(bin, 'codex');
  const git = (...args) => execFileSync('git', ['-C', workspace, ...args], { encoding:'utf8' }).trim();
  git('init', '-qb', 'main');
  writeFileSync(join(workspace, 'base'), 'checked out\n');
  git('add', 'base');
  git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'init');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *" worktree add "*)
  touch "$RELAY_TEST_ENTERED"
  i=0
  while [ ! -f "$RELAY_TEST_RELEASE" ]; do
    [ "$i" -lt 120 ] || exit 1
    sleep 0.05
    i=$((i+1))
  done
;; esac
exec "$RELAY_TEST_GIT" "$@"
`, { mode:0o700 });
  writeFileSync(fakeCodex, '#!/bin/sh\ntouch "$RELAY_TEST_CODEX_STARTED"\n', { mode:0o700 });
  const worker = startWorker(t, dir, socketDir, '', {
    PATH:bin + ':' + process.env.PATH, CODEX_RELAY_CODEX:fakeCodex,
    RELAY_TEST_GIT:execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding:'utf8' }).trim(),
    RELAY_TEST_ENTERED:entered, RELAY_TEST_RELEASE:release, RELAY_TEST_CODEX_STARTED:codexStarted,
  });
  const path = join(socketDir, 'events.sock');
  await waitForWorkerPath(path, worker);
  const client = new WorkerClient(path);
  t.after(() => client.close());
  const roots = [workspace], requestKey = 'slow-worktree';
  const hostProof = createHmac('sha256', readFileSync(join(socketDir, 'context.key')))
    .update(JSON.stringify([origin, roots])).digest('hex');
  const context = { origin, roots, hostProof };
  const row = () => JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE request_key=?').get(requestKey).body);
  const dispatched = client.request('dispatch', { ...context, title:'创建工作树', goal:'检查启动', requestKey, worktree:true });
  let takeover;
  try {
    await waitForWorkerPath(entered, worker);
    const planned = row(), { id } = planned;
    assert.deepEqual([planned.status, planned.worktreePhase, planned.lease], ['starting', 'planned', true]);
    assert.equal(planned.baseCommit, git('rev-parse', 'HEAD'));
    assert(!existsSync(planned.worktreePath));
    const inspect = () => client.request('inspect', { ...context, id }, AbortSignal.timeout(1500));
    assert.equal((await inspect()).status, 'starting', 'inspect must return before Git is unblocked');
    assert.equal((await dispatched).id, id);

    takeover = client.request('control', { ...context, id, action:'takeover' });
    assert.equal((await inspect()).status, 'stopping');
    assert.deepEqual([row().worktreePhase, row().lease], ['planned', true]);
  } finally {
    writeFileSync(release, 'go');
    await dispatched;
    if (takeover) assert.equal((await takeover).status, 'host');
  }
  const created = row();
  assert.deepEqual([created.worktreePhase, created.lease, created.threadId], ['created', true, null]);
  assert.equal(readFileSync(join(created.worktreePath, 'base'), 'utf8'), 'checked out\n');
  assert(!existsSync(codexStarted));
});

test('client forwards cancel and deadline frames and replays only reads after a broken socket', { timeout:6000 }, async t => {
  const { store } = fixture(t);
  const path = join(store.worktreesDir, '..', 'fake.sock');
  const frames = [], sockets = new Set();
  let connections = 0;
  const server = net.createServer(socket => {
    const connection = ++connections;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    createInterface({ input:socket }).on('line', line => {
      const request = JSON.parse(line);
      frames.push({ ...request, connection });
      if (request.id === 0 || (connection === 2 && request.method === 'board'))
        send(socket, { id:request.id, result:{ connection } });
      if (request.method === 'v2/control') socket.destroy();
    });
  });
  server.listen(path);
  await once(server, 'listening');
  const client = new WorkerClient(path);
  t.after(() => {
    client.close();
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  const frameFor = async predicate => {
    const deadline = performance.now() + 1200;
    while (performance.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail('expected frame ' + JSON.stringify(frames));
  };
  const controller = new AbortController();
  const poll = client.request('board', { revision:'abort' }, controller.signal);
  const sent = await frameFor(frame => frame.args?.revision === 'abort');
  controller.abort();
  await assert.rejects(poll, /请求已关闭/);
  assert.equal((await frameFor(frame => frame.cancel && frame.id === sent.id)).connection, 1);

  t.mock.timers.enable({ apis:['setTimeout'] });
  const timed = client.request('board', { revision:'deadline' });
  const expired = await frameFor(frame => frame.args?.revision === 'deadline');
  t.mock.timers.tick(40000);
  await assert.rejects(timed, /未及时响应/);
  assert.equal((await frameFor(frame => frame.cancel && frame.id === expired.id)).connection, 1);
  t.mock.timers.reset();

  const recover = client.request('board', { revision:'replay' });
  const mutation = assert.rejects(client.request('control', { action:'resume' }), /连接已断开/);
  assert.deepEqual(await recover, { connection:2 });
  await mutation;
  assert.equal(frames.filter(frame => frame.method === 'v2/control').length, 1);
  assert.deepEqual(frames.filter(frame => frame.args?.revision === 'replay').map(frame => frame.connection), [1, 2]);
});

test('a second worker using another socket directory cannot recover or terminate a live task', { timeout:8000 }, async t => {
  const { store, workspace } = fixture(t);
  const dir = join(store.worktreesDir, '..');
  const firstDir = join(dir, 'first-socket'), secondDir = join(dir, 'second-socket');
  const worker = startWorker(t, dir, firstDir);
  await waitForWorkerPath(join(firstDir, 'events.sock'), worker);
  // Recovery signals the process group. The fixture owns its own group and is reaped during teardown.
  const processGroup = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached:true, stdio:'ignore' });
  const finished = once(processGroup, 'exit');
  t.after(async () => { processGroup.kill('SIGKILL'); await finished; });
  await once(processGroup, 'spawn');
  const pid = processGroup.pid;
  const birth = process.platform === 'darwin' ? 'darwin:' + execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='],
    { encoding:'utf8', env:{ LC_ALL:'C', TZ:'UTC0' } }).trim()
    : readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1).split(' ')[19];
  const record = { id:'running', requestKey:'running', origin, status:'running', mode:'write', lease:true,
    pid, birth, cwd:workspace, events:[], commands:[] };
  store.persist(record);
  const row = () => store.db.prepare('SELECT body FROM tasks WHERE id=?').get(record.id).body;
  const before = row();
  const second = startWorker(t, dir, secondDir);
  const [code] = await second.exited;
  assert.equal(code, 1);
  assert.match(second.errors(), /数据目录已由另一 worker 占用/);

  // A routed standby keeps its notification socket open while the first worker holds the data lock.
  const route = 's-12345678', standbyDir = join(dir, 'standby');
  const standby = startWorker(t, dir, standbyDir, route);
  await waitForWorkerPath(join(standbyDir, `n-${route}.sock`), standby);
  await waitForWorkerPath(join(standbyDir, 'worker.lock.sqlite'), standby);
  assert.equal(standby.child.kill(), true);
  assert.deepEqual(await standby.exited, [0, null], standby.errors());

  assert.equal(existsSync(join(standbyDir, 'context.key')), false);
  assert.equal(existsSync(join(standbyDir, 'events.sock')), false);
  assert.equal(existsSync(join(secondDir, 'context.key')), false);
  assert.equal(existsSync(join(secondDir, 'events.sock')), false);
  assert.equal(row(), before);
  assert.equal(processGroup.exitCode, null);
  process.kill(pid, 0);
});

test('coding acceptance records a committed review only for the current task and event', async t => {
  const f = fixture(t);
  const task = await f.dispatch({ mode: 'read' });
  f.supervisor.finish(task.id);
  const expectedNotice = f.store.tasks.get(task.id).noticeId;
  const accept = { ...f.context(), id: task.id, action: 'accept', expectedNotice, note: 'checked result file' };
  await assert.rejects(f.supervisor.control(accept), /核对这笔任务的当前结果/);

  f.store.db.exec(`CREATE TRIGGER fail_review BEFORE UPDATE ON tasks
    BEGIN SELECT RAISE(ABORT, 'review write failed'); END`);
  const review = { ...f.context(), id: task.id, review: true, expectedNotice };
  assert.throws(() => f.supervisor.inspect(review), /review write failed/);
  await assert.rejects(f.supervisor.control(accept), /核对这笔任务的当前结果/);
  f.store.db.exec('DROP TRIGGER fail_review');
  assert.equal(f.supervisor.inspect(review).status, 'review');

  f.store.db.exec(`CREATE TRIGGER fail_accept BEFORE UPDATE ON tasks
    BEGIN SELECT RAISE(ABORT, 'accept write failed'); END`);
  await assert.rejects(f.supervisor.control(accept), /accept write failed/);
  assert.equal(f.status(task.id), 'review');
  assert.ok(f.store.tasks.get(task.id).events.every(event => event.kind !== 'accepted'));
  f.store.db.exec('DROP TRIGGER fail_accept');
  assert.equal((await f.supervisor.control(accept)).status, 'done');
});

test('dispatch validates host context, workspace and required fields', async t => {
  const f = fixture(t);
  await assert.rejects(f.supervisor.dispatch({ ...f.context(), hostProof: '0'.repeat(64), title: 'T', goal: 'G', requestKey: 'x' }),
    /宿主校验/);
  await assert.rejects(f.supervisor.dispatch({ ...f.context(), origin: 'not-a-uuid', title: 'T', goal: 'G', requestKey: 'x' }),
    /原对话 ID/);
  await assert.rejects(f.dispatch({ cwd: base }), /挂载的工作区/);
  await assert.rejects(f.dispatch({ cwd: 'relative/path' }), /绝对工作目录/);
  await assert.rejects(f.dispatch({ title: ' ' }), /标题/);
  await assert.rejects(f.dispatch({ mode: 'admin' }), /工作区模式/);
  await assert.rejects(f.dispatch({ mode: 'read', permission: 'full' }), /只读任务/);
  await assert.rejects(f.dispatch({ difficulty: 'impossible' }), /未知的任务难度/);
  const view = await f.dispatch({ cwd: undefined, difficulty: 'simple' });
  assert.equal(view.cwd, f.workspace, 'a single root is the default workspace');
  assert.deepEqual([view.model, view.effort, view.permission], ['gpt-6-luna', 'low', 'default']);
});

test('requestKey retries are idempotent and reject changed parameters', async t => {
  const f = fixture(t);
  const first = await f.dispatch({ requestKey: 'same', goal: 'Fix it' });
  const retry = await f.dispatch({ requestKey: 'same', goal: 'Fix it' });
  assert.equal(retry.id, first.id);
  assert.equal(f.store.tasks.size, 1);
  await assert.rejects(f.dispatch({ requestKey: 'same', goal: 'Something else' }), /另一个任务/);
  await assert.rejects(f.dispatch({ requestKey: 'same', goal: 'Fix it', permission: 'auto' }), /首次派单权限/);
  const foreign = await f.dispatch({ requestKey: 'same', goal: 'Other conversation' }, other);
  assert.notEqual(foreign.id, first.id, 'request keys are scoped per conversation');
});

test('read-only dispatch fixes the selected input paths under its initial request key', async t => {
  const f = fixture(t);
  const args = { requestKey:'with-input', mode:'read', inputFiles:['docs/input.txt'] };
  const first = await f.dispatch(args);
  const retry = await f.dispatch({ ...args, inputFiles:['docs/input.txt', 'docs/input.txt'] });
  assert.equal(retry.id, first.id);
  assert.deepEqual(f.store.tasks.get(first.id).inputFiles, ['docs/input.txt']);
  await assert.rejects(f.dispatch({ ...args, inputFiles:['sibling.txt'] }), /首次输入文件/);
  await assert.rejects(f.dispatch({ ...args, inputFiles:undefined }), /首次输入文件/);
  await assert.rejects(f.dispatch({ ...args, mode:'write' }), /普通只读/);
  await assert.rejects(f.dispatch({ ...args, goalMode:true }), /普通只读/);
  assert.equal(f.store.tasks.size, 1);
});

test('template dispatch persists the canonical ID and compares rendered retries', async t => {
  const previous = process.env.CODEX_RELAY_TEMPLATES;
  process.env.CODEX_RELAY_TEMPLATES = '{}';
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_RELAY_TEMPLATES;
    else process.env.CODEX_RELAY_TEMPLATES = previous;
  });
  const f = fixture(t);
  const args = { template: '代码审查', requestKey: 'review-template', title: undefined, goal: undefined, target: 'app/src' };
  const view = await f.dispatch(args);
  assert.deepEqual([view.title, view.template, view.mode, view.difficulty, view.worktree, view.sandbox],
    ['代码审查', 'code-review', 'read', 'hard', false, 'read-only']);
  const task = f.store.tasks.get(view.id);
  assert.equal(task.template, 'code-review');
  assert.equal(task.prompt, task.goal);
  assert.match(task.goal, /任务范围\napp\/src/);
  const retry = await f.dispatch({ ...args, template: 'code-review', title: '代码审查', mode: 'read', worktree: false });
  assert.equal(retry.id, view.id);
  for (const changes of [{ title: '另一标题' }, { goal: '新要求' }, { target: 'docs' }, { template: 'add-tests' }]) {
    await assert.rejects(f.dispatch({ ...args, ...changes }), /新的 requestKey/);
  }
  await assert.rejects(f.dispatch({ ...args, template: undefined, title: task.title, goal: task.goal, mode: 'read', difficulty: 'hard' }),
    /新的 requestKey/);
  await assert.rejects(f.dispatch({ ...args, template: undefined }), /派单需要标题、任务/);
  await assert.rejects(f.dispatch({ ...args, requestKey: 'invalid-worktree', worktree: true }), /仅用于.*write/);
  const board = f.store.board({ selected: view.id, includeGraphs: false, query: 'code-review' });
  assert.equal(board.filteredTotal, 1);
  assert.equal(board.tasks[0].template, 'code-review');
  assert.equal(board.selected.template, 'code-review');
  assert.deepEqual(board.selected.acceptanceCriteria, task.acceptanceCriteria);
  assert.deepEqual(board.templates.map(({ id }) => id), ['fix-tests', 'add-tests', 'code-review', 'bugfix']);
  const review = board.templates.find(({ id }) => id === 'code-review');
  assert.deepEqual(Object.keys(review).sort(), ['description', 'difficulty', 'id', 'mode', 'name', 'promptHint', 'worktree']);
  review.name = '面板副本';
  assert.equal(f.store.board().templates.find(({ id }) => id === 'code-review').name, '代码审查');
  process.env.CODEX_RELAY_TEMPLATES = '{';
  const bad = f.store.board({ selected: view.id });
  assert.match(bad.templateError, /有效 JSON/);
  assert.equal(bad.selected.id, view.id);
  await assert.rejects(f.dispatch({ ...args, requestKey: 'bad-custom-config' }), /有效 JSON/);
  assert.equal((await f.dispatch()).template, undefined);
});

test('timeout overrides validate, inherit on resume and retain the original dispatch identity', async t => {
  const f = fixture(t);
  for (const [key, value] of [['idleTimeoutMs', -1], ['commandTimeoutMs', 1.5], ['timeoutMs', 0]])
    await assert.rejects(f.dispatch({ [key]: value }), new RegExp(key));
  const args = { requestKey: 'timeouts', idleTimeoutMs: 0, commandTimeoutMs: 456, timeoutMs: 123 };
  const first = await f.dispatch(args);
  assert.deepEqual(f.store.view(f.store.tasks.get(first.id), true).timeouts,
    { idleTimeoutMs: 0, commandTimeoutMs: 456, timeoutMs: 123 });
  for (const key of ['idleTimeoutMs', 'commandTimeoutMs', 'timeoutMs'])
    await assert.rejects(f.dispatch({ ...args, [key]: undefined }), /首次超时配置/);
  f.supervisor.finish(first.id, 'blocked');
  await assert.rejects(f.control(first.id, 'cancel', { idleTimeoutMs: 0 }), /仅用于 resume/);
  await assert.rejects(f.control(first.id, 'resume', { note: 'new clue', timeoutMs: 0 }), /timeoutMs/);
  const resumed = await f.control(first.id, 'resume', { note: 'new clue', commandTimeoutMs: 0 });
  assert.deepEqual(resumed.timeouts, { idleTimeoutMs: 0, commandTimeoutMs: 0, timeoutMs: 123 });
  assert.equal((await f.dispatch(args)).id, first.id);
  await assert.rejects(f.dispatch({ ...args, commandTimeoutMs: 0 }), /首次超时配置/);
});

test('watchdog environment preserves the RPC default and accepts command timeout disablement', t => {
  for (const key of ['CODEX_RELAY_TURN_IDLE_MS', 'CODEX_RELAY_COMMAND_IDLE_MS']) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  process.env.CODEX_RELAY_TURN_IDLE_MS = '0';
  process.env.CODEX_RELAY_COMMAND_IDLE_MS = '321';
  assert.deepEqual([new Supervisor().idleMs, new Supervisor().commandIdleMs], [0, 321]);
  process.env.CODEX_RELAY_TURN_IDLE_MS = 'invalid';
  process.env.CODEX_RELAY_COMMAND_IDLE_MS = '0';
  assert.deepEqual([new Supervisor().idleMs, new Supervisor().commandIdleMs], [1800000, 0]);
});

test('write tasks on the same or nested directory queue while reads run concurrently', async t => {
  const f = fixture(t);
  const app = join(f.workspace, 'app');
  const a = await f.dispatch({ cwd: app });
  const nested = await f.dispatch({ cwd: join(app, 'src') });
  const sibling = await f.dispatch({ cwd: join(f.workspace, 'docs') });
  const reader = await f.dispatch({ cwd: app, mode: 'read' });
  assert.deepEqual(f.supervisor.started, [a.id, sibling.id, reader.id]);
  assert.equal(f.store.view(f.store.tasks.get(nested.id)).waitInfo.kind, 'write_lock');

  f.supervisor.finish(a.id);
  assert.equal(f.status(a.id), 'review');
  assert.equal(f.status(nested.id), 'queued', 'review keeps the write lock until acceptance');
  await assert.rejects(f.control(a.id, 'accept', {}, other), /没有这项派单/);
  await f.control(a.id, 'accept', { note: 'looks good' });
  assert.equal(f.status(a.id), 'done');
  assert.equal(f.store.tasks.get(a.id).lease, false);
  assert.equal(f.supervisor.started.at(-1), nested.id);
});

test('the concurrency cap queues runnable tasks and reuses freed slots', async t => {
  const f = fixture(t, { maxConcurrent: 2 });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await f.dispatch({ mode: 'read' })).id);
  assert.deepEqual(f.supervisor.started, ids.slice(0, 2));
  assert.equal(f.store.view(f.store.tasks.get(ids[2])).waitInfo.kind, 'concurrency');
  f.supervisor.finish(ids[0], 'blocked');
  assert.equal(f.status(ids[0]), 'blocked');
  assert.deepEqual(f.supervisor.started, ids);
});

test('dependencies gate scheduling and reject self references and cycles', async t => {
  const f = fixture(t);
  const upstream = await f.dispatch({ requestKey: 'up', mode: 'read' });
  await assert.rejects(f.dispatch({ requestKey: 'self', dependsOn: ['self'] }), /任务自身/);
  await assert.rejects(f.dispatch({ dependsOn: ['missing'] }), /当前对话内已存在/);
  const foreignUp = await f.dispatch({ requestKey: 'foreign' }, other);
  await assert.rejects(f.dispatch({ dependsOn: [foreignUp.id] }), /当前对话内已存在/);
  const downstream = await f.dispatch({ mode: 'read', dependsOn: ['up'] });
  assert.deepEqual(downstream.dependsOn, [upstream.id]);
  assert.equal(downstream.waitInfo.kind, 'upstream');
  assert.ok(!f.supervisor.started.includes(downstream.id));

  // A stored cycle can only arise from corrupt data, but resolution must still terminate with an error.
  f.store.tasks.get(upstream.id).dependsOn = [downstream.id];
  await assert.rejects(f.dispatch({ dependsOn: [upstream.id] }), /成环/);
  f.store.tasks.get(upstream.id).dependsOn = [];

  f.supervisor.finish(upstream.id);
  assert.ok(!f.supervisor.started.includes(downstream.id), 'review is not enough to release downstreams');
  await f.control(upstream.id, 'accept', { note: 'accepted note' });
  assert.ok(f.supervisor.started.includes(downstream.id));
  const context = f.supervisor.dependencyContext(f.store.tasks.get(downstream.id));
  assert.match(context, /done summary/);
  assert.match(context, /accepted note/);
});

test('large dependency evidence moves to a private file without losing any upstream', async t => {
  const f = fixture(t);
  const ups = [];
  for (let i = 0; i < 6; i++) {
    const up = f.store.tasks.get((await f.dispatch({ mode: 'read', nodeLabel: 'node-' + i })).id);
    up.result = { summary: 's'.repeat(5000), evidence: 'e'.repeat(5000) };
    up.current = 'c'.repeat(5000);
    ups.push(up.id);
  }
  const first = f.store.tasks.get(ups[0]);
  first.kind = 'discussion';
  first.current = '<codex-relay-main-review>PRIVATE_GUIDE</codex-relay-main-review>\nacceptance facts';
  first.result.disagreement = '<codex-relay-host-guide>PRIVATE_GUIDE</codex-relay-host-guide>';
  const context = f.supervisor.dependencyContext({ dependsOn: ups });
  assert.ok(context.length > 12000);
  const run = {};
  const pointer = await f.supervisor.dependencyInput({dependsOn:ups},run);
  assert.ok(pointer.includes(run.evidenceFile.path));
  assert.equal(readFileSync(run.evidenceFile.path,'utf8'),context);
  await run.evidenceFile.remove();
  assert.equal(existsSync(run.evidenceFile.path),false);
  assert.match(context, /acceptance facts/);
  assert.doesNotMatch(context, /PRIVATE_GUIDE|分歧与限制/);
  for (let i = 0; i < 6; i++) assert.ok(context.includes('node-' + i));
  assert.equal(f.supervisor.dependencyContext({ dependsOn: [] }), '');
});

test('cancel cascade stops queued descendants only within the conversation', async t => {
  const f = fixture(t);
  const root = await f.dispatch({ mode: 'read' });
  const child = await f.dispatch({ mode: 'read', dependsOn: [root.id] });
  const grandchild = await f.dispatch({ mode: 'read', dependsOn: [child.id] });
  const unrelated = await f.dispatch({ mode: 'read', cwd: join(f.workspace, 'docs') });
  f.supervisor.finish(root.id, 'blocked');
  await f.control(root.id, 'cancel', { cascade: true });
  assert.deepEqual([root, child, grandchild].map(t => f.status(t.id)), ['cancelled', 'cancelled', 'cancelled']);
  const cancelled = f.store.view(f.store.tasks.get(grandchild.id), true, { include:['activity'] });
  assert.match(cancelled.events.at(-1).text, /级联取消/);
  assert.notEqual(f.status(unrelated.id), 'cancelled');
});

test('control enforces the state machine for accept, resume and ask_user', async t => {
  const f = fixture(t);
  const task = await f.dispatch({ mode: 'read', difficulty: 'hard' });
  await assert.rejects(f.control(task.id, 'accept'), /待验收/);
  await assert.rejects(f.control(task.id, 'resume', { note: 'x' }), /继续任务需要/);
  await assert.rejects(f.control(task.id, 'accept', { permission: 'auto' }), /仅用于 resume/);
  await assert.rejects(f.control(task.id, 'claim'), /只有讨论任务/);
  const blocked = f.supervisor.finish(task.id, 'blocked');
  assert.equal(blocked.delivery, 'pending');
  assert.ok(blocked.noticeId);
  await assert.rejects(f.control(task.id, 'resume', { note: 'x', expectedNotice: '00000000-0000-4000-8000-000000000000' }), /已过期/);
  await assert.rejects(f.control(task.id, 'resume', { note: '  ' }), /新线索/);
  await f.control(task.id, 'ask_user', { note: 'Which database?' });
  assert.equal(f.status(task.id), 'waiting_user');
  const resumed = await f.control(task.id, 'resume', { note: 'Use SQLite', effort: 'low' });
  assert.deepEqual([resumed.status, resumed.model, resumed.effort, resumed.difficulty], ['starting', 'gpt-6.2-sol', 'low', 'hard']);
  assert.equal(f.store.tasks.get(task.id).prompt.includes('Use SQLite'), true);
  assert.equal(resumed.noticeId, null);
});

test('discussions default to Astra 6.3 max with fixed read-only permissions and main-only acceptance', async t => {
  const f = fixture(t);
  const discuss = fields => f.supervisor.dispatch({ ...f.context(), title: 'D', requestKey: 'd' + Math.random(),
    question: 'Q?', position: 'P', cwd: f.workspace, ...fields }, true);
  await assert.rejects(discuss({ position: '' }), /判断或疑点/);
  await assert.rejects(discuss({ model: 'gpt-6.2-sol' }), /仅支持 Astra/);
  await assert.rejects(discuss({ difficulty: 'standard' }), /编码难度/);
  await assert.rejects(discuss({ sandbox: 'workspace-write' }), /权限固定/);
  await assert.rejects(discuss({ delegate: 'subagent', delegateOrigin: other }), /只能传一个/);
  const view = await discuss({ materials: 'results.csv' });
  assert.deepEqual([view.kind, view.model, view.effort, view.mode, view.sandbox], ['discussion', 'gpt-6.3-astra', 'max', 'read', 'read-only']);
  f.supervisor.finish(view.id);
  await assert.rejects(f.control(view.id, 'accept', { note: 'Final synthesis' }), /开始本轮主对话审核/);
  assert.match(f.supervisor.inspect({ ...f.context(), id:view.id, review:true }).reviewPrompt, /codex-relay-main-review/);
  await assert.rejects(f.control(view.id, 'resume', { note: 'more', difficulty: 'hard' }), /编码难度/);
  await assert.rejects(f.control(view.id, 'accept', { note: ' ' }), /结论/);
  await f.control(view.id, 'accept', { note: 'Final synthesis' });
  const detail = f.store.view(f.store.tasks.get(view.id), true);
  assert.deepEqual(detail.discussion.map(m => m.actor), ['main', 'main']);
  assert.equal(detail.discussion.at(-1).body, 'Final synthesis');

  const delegated = await discuss({ delegate: 'subagent' });
  assert.equal(delegated.awaitingDelegate, true);
  assert.equal(delegated.waitInfo.kind, 'awaiting_delegate');
  assert.ok(!f.supervisor.started.includes(delegated.id));
});

test('a pre-upgrade discussion keeps its original request receipt and can explicitly move to Astra 6.3', async t => {
  const f = fixture(t);
  const args = { ...f.context(), title:'D', requestKey:'legacy', question:'Q?', position:'P', cwd:f.workspace };
  const legacy = await f.supervisor.dispatch({ ...args, model:'gpt-6.2-astra' }, true);
  const resume = fields => {
    f.supervisor.finish(legacy.id);
    f.supervisor.inspect({ ...f.context(), id:legacy.id, review:true });
    return f.control(legacy.id, 'resume', { note:'more', ...fields });
  };
  assert.equal((await resume({})).model, 'gpt-6.2-astra');
  const next = await resume({ model:'gpt-6.3-astra', effort:'high' });
  assert.deepEqual([next.model, next.effort], ['gpt-6.3-astra', 'high']);
  assert.equal((await f.supervisor.dispatch(args, true)).id, legacy.id);
  await assert.rejects(f.supervisor.dispatch({ ...args, model:'gpt-6.3-astra' }, true), /requestKey/);
});

test('recover requeues tasks that were active when the worker stopped', async t => {
  const f = fixture(t);
  const view = await f.dispatch({ mode: 'read' });
  const record = f.store.tasks.get(view.id);
  record.status = 'running';
  f.store.persist(record);
  f.supervisor.runs.clear();
  f.supervisor.started.length = 0;
  await f.supervisor.recover();
  assert.equal(record.recovering, true);
  assert.deepEqual(f.supervisor.started, [view.id], 'the recovered task is rescheduled');
  assert.equal(record.current, '核对退出前的执行记录');
});

test('turn diff skips exact raw repeats including a truncated tail and accepts new content', async t => {
  const f = fixture(t);
  const { id } = await f.dispatch();
  const task = f.store.tasks.get(id);
  const run = f.supervisor.runs.get(id);
  const preview = t.mock.method(f.store, 'preview', () => {});
  const raw = 'diff --git a/a.js b/a.js\n' + 'x'.repeat(131072);
  const update = (turnId, diff) => f.supervisor.message(task, run,
    { method:'turn/diff/updated', params:{ turnId, diff } });
  update('one', raw);
  const first = task.changedFiles;
  update('one', raw);
  assert.equal(task.changedFiles, first);
  assert.equal(preview.mock.callCount(), 1);
  update('one', raw + 'tail');
  assert.notEqual(task.changedFiles, first);
  assert.equal(task.diff, raw + 'tail');
  update('two', raw + 'tail');
  assert.equal(task.diffTurnId, 'two');
  assert.equal(preview.mock.callCount(), 3);
});

test('Linux runtime socket path ignores XDG_RUNTIME_DIR differences between SSH and GUI sessions', () => {
  if (process.platform !== 'linux') return;
  const readSocketDir = xdg => execFileSync(process.execPath, [
    '--input-type=module', '-e', "import { socketDir } from './src/paths.mjs'; process.stdout.write(socketDir);",
  ], { encoding: 'utf8', env: { ...process.env, CODEX_RELAY_SOCKET_DIR: '', XDG_RUNTIME_DIR: xdg } });
  assert.equal(readSocketDir(''), readSocketDir('/run/user/999999'));
});

test('adoption transfers only the explicitly authorized task and keeps dependency ownership', async t => {
  const f = fixture(t);
  const foreignWs = join(base, 'foreign-ws-' + Math.random());
  mkdirSync(foreignWs, { recursive: true });
  const outsider = '11111111-2222-4333-8444-555555555555';
  const targetCaller = '22222222-2222-4333-8444-555555555555';
  const target = f.context(targetCaller);
  const approved = id => ({ ...target, id, adoptionProof: signAdoption(target.origin, target.roots, id) });

  const upstream = await f.dispatch({ mode: 'read', requestKey: 'up' });
  const child = await f.dispatch({ mode: 'read', requestKey: 'child', dependsOn: [upstream.id] });
  assert.equal(f.status(child.id), 'queued');

  const unrelated = await f.dispatch({ mode: 'read', requestKey: 'extra' });
  f.supervisor.finish(unrelated.id);
  await f.control(unrelated.id, 'accept', { note: 'unrelated done' });

  const discQueued = await f.supervisor.dispatch({
    ...f.context(), title: 'D', requestKey: 'disc-delegated',
    question: 'Q?', position: 'P', cwd: f.workspace, delegate: 'subagent',
  }, true);
  assert.equal(f.status(discQueued.id), 'queued');

  const outsideTask = await f.supervisor.dispatch({
    ...f.context(outsider, [foreignWs]), title: 'Out', requestKey: 'out-1',
    goal: 'G', cwd: foreignWs, mode: 'read',
  });

  const listed = f.supervisor.adopt(target);
  assert.deepEqual(listed.sessions.map(s => [s.origin, s.total]), [[origin, 4]]);
  assert.equal(listed.sessions[0].counts.queued, 2);
  assert.equal(listed.sessions[0].counts.done, 1);
  assert.throws(() => f.supervisor.adopt({ ...target, fromOrigin: origin }), /单笔任务 ID/);
  assert.throws(() => f.supervisor.adopt({ ...approved(child.id), scope: 'all' }), /单笔任务 ID/);
  assert.throws(() => f.supervisor.adopt({ ...target, id: child.id, adoptionProof: target.hostProof }), /用户明确授权/);
  assert.throws(() => f.supervisor.adopt({ ...approved(child.id), id: upstream.id }), /用户明确授权/);
  assert.throws(() => f.supervisor.adopt({ ...approved(child.id), ...f.context(outsider) }), /用户明确授权/);
  assert.throws(() => f.supervisor.adopt(approved(outsideTask.id)), /挂载的工作区/);
  assert.throws(() => f.supervisor.adopt({ ...approved(child.id), fromOrigin: outsider }), /不属于该原对话/);

  const result = f.supervisor.adopt({ ...approved(child.id), fromOrigin: origin });
  assert.equal(result.adoptedCount, 1);
  assert.deepEqual(result.tasks.map(x => x.id), [child.id]);
  assert.equal(f.store.tasks.get(child.id).origin, targetCaller);
  assert.equal(f.store.tasks.get(upstream.id).origin, origin);
  assert.equal(f.store.tasks.get(unrelated.id).origin, origin);
  assert.equal(f.store.tasks.get(discQueued.id).origin, origin);
  assert.equal(f.store.tasks.get(discQueued.id).awaitingDelegate, true);
  assert.throws(() => f.supervisor.inspect({ ...f.context(), id: child.id }), /没有这项派单/);
  assert.throws(() => f.supervisor.inspect({ ...target, id: upstream.id }), /没有这项派单/);
  await assert.rejects(f.dispatch({ mode: 'read', dependsOn: [upstream.id] }, targetCaller), /当前对话内已存在/);
  assert.equal(f.supervisor.inspect({ ...target, id: child.id }).waitInfo.blockers[0].id, upstream.id);

  f.supervisor.finish(upstream.id);
  assert.equal(f.status(child.id), 'queued');
  await f.control(upstream.id, 'accept', { note: 'up done' });
  assert.equal(f.status(child.id), 'starting');
  assert.deepEqual(f.supervisor.adopt(approved(child.id)).tasks, []);

  const pending = f.supervisor.adopt(approved(discQueued.id));
  assert.deepEqual(pending.tasks.map(task => task.id), [discQueued.id]);
  assert.equal(f.store.tasks.get(discQueued.id).awaitingDelegate, false);
  assert.ok(f.supervisor.started.includes(discQueued.id));
});

test('simultaneous conversation adoptions do not transfer newly claimed tasks twice', async t => {
  const f = fixture(t);
  const task = await f.dispatch({ mode: 'read' });
  const third = '11111111-2222-4333-8444-555555555555';
  const request = caller => {
    const context = f.context(caller);
    return { ...context, scope:'conversation', adoptionProof:signConversationAdoption(caller, context.roots) };
  };
  const requests = [request(other), request(third)];
  const results = await Promise.all(requests.map(args => f.supervisor.adopt(args)));
  const winner = results.findIndex(result => result.adoptedCount === 1);
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].adoptedCount, 0);
  assert.equal(f.store.tasks.get(task.id).origin, requests[winner].origin);
});

test('adoption hook signs one task and asks the host when the directive is ambiguous', t => {
  const f = fixture(t);
  const id = '11111111-2222-4333-8444-555555555555';
  const hook = fileURLToPath(new URL('../scripts/context.mjs', import.meta.url));
  const runHook = (args, lastUserInput, name = 'mcp_codex_relay_relay_adopt') => JSON.parse(execFileSync(
    process.execPath, [hook], {
      input: JSON.stringify({ conversationId: origin, workspacePaths: [f.workspace],
        toolCall: { name, args }, lastUserInput }),
      encoding: 'utf8',
    },
  ));
  const explicit = runHook({ id }, '请接管任务 ' + id);
  assert.equal(explicit.decision, 'allow');
  assert.equal(explicit.overwrite.adoptionProof, signAdoption(origin, [f.workspace], id));
  assert.equal(runHook({ id }, 'adopt task ' + id).decision, 'allow');
  for (const phrase of ['请不要接管任务 ' + id, '请回顾这个派单 ' + id,
    '请接管任务 ' + id + ' 和另一个', '接管同标题的派单', undefined]) {
    const gated = runHook({ id }, phrase);
    assert.equal(gated.decision, 'force_ask');
    assert.ok(gated.reason.includes(id));
  }
  assert.equal(runHook({ id: [id] }, '请接管任务 ' + id).decision, 'deny');
  assert.equal(runHook({}, '').overwrite.adoptionProof, undefined);
  assert.equal(runHook({ id }, '请接管任务 ' + id, 'relay_inspect').overwrite.adoptionProof, undefined);
});
