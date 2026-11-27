import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// paths.mjs resolves the socket directory at import time, so configure it before loading the modules.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'relay-supervisor-')));
process.env.CODEX_RELAY_SOCKET_DIR = join(base, 'socket');
mkdirSync(process.env.CODEX_RELAY_SOCKET_DIR, { mode: 0o700 });
writeFileSync(join(process.env.CODEX_RELAY_SOCKET_DIR, 'context.key'), 'k'.repeat(32), { mode: 0o600 });
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const { sign } = await import('../src/context.mjs');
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
  const control = (id, action, fields = {}, caller = origin) => supervisor.control({ ...context(caller), id, action, ...fields });
  const status = id => store.tasks.get(id).status;
  return { store, supervisor, workspace, context, dispatch, control, status };
}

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

test('dependency context stays within its budget and shares space across upstreams', async t => {
  const f = fixture(t);
  const ups = [];
  for (let i = 0; i < 6; i++) {
    const up = f.store.tasks.get((await f.dispatch({ mode: 'read', nodeLabel: 'node-' + i })).id);
    up.result = { summary: 's'.repeat(5000), evidence: 'e'.repeat(5000) };
    up.current = 'c'.repeat(5000);
    ups.push(up.id);
  }
  const context = f.supervisor.dependencyContext({ dependsOn: ups });
  assert.ok(context.length <= 12000, String(context.length));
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
  assert.match(f.store.tasks.get(grandchild.id).events.at(-1).text, /级联取消/);
  assert.notEqual(f.status(unrelated.id), 'cancelled');
});

test('control enforces the state machine for accept, resume and ask_user', async t => {
  const f = fixture(t);
  const task = await f.dispatch({ mode: 'read', difficulty: 'hard' });
  await assert.rejects(f.control(task.id, 'accept'), /待验收/);
  await assert.rejects(f.control(task.id, 'resume', { note: 'x' }), /待处理的任务/);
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

test('discussions use fixed Astra settings and main-only acceptance', async t => {
  const f = fixture(t);
  const discuss = fields => f.supervisor.dispatch({ ...f.context(), title: 'D', requestKey: 'd' + Math.random(),
    question: 'Q?', position: 'P', cwd: f.workspace, ...fields }, true);
  await assert.rejects(discuss({ position: '' }), /判断或疑点/);
  await assert.rejects(discuss({ sandbox: 'workspace-write' }), /权限固定/);
  await assert.rejects(discuss({ delegate: 'subagent', delegateOrigin: other }), /只能传一个/);
  const view = await discuss({ materials: 'results.csv' });
  assert.deepEqual([view.kind, view.model, view.effort, view.mode, view.sandbox], ['discussion', 'gpt-6.2-astra', 'max', 'read', 'read-only']);
  f.supervisor.finish(view.id);
  await assert.rejects(f.control(view.id, 'resume', { note: 'more', difficulty: 'hard' }), /Astra\/max/);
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
