import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordDiff, recordFileChanges } from '../src/diffs.mjs';
import { Store, defaultRetentionDays, retentionDays } from '../src/store.mjs';

const origin = '11111111-2222-4333-8444-555555555555';
const day = 86400000;

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-store-')));
  const stores = [];
  const open = () => { const store = new Store(dir); stores.push(store); return store; };
  t.after(() => {
    for (const store of stores) { try { store.close(); } catch { /* Already closed. */ } }
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = name => { const path = join(dir, name); mkdirSync(path, { recursive: true }); return path; };
  return { dir, open, workspace };
}

let counter = 0;
function task(fields = {}) {
  counter++;
  return { id: 'task-' + counter, origin, requestKey: 'key-' + counter, title: 'Task ' + counter, goal: 'goal',
    cwd: '/work', mode: 'write', kind: 'execution', model: 'gpt-6.2-sol', effort: 'high', status: 'queued',
    current: '', created: new Date().toISOString(), lease: false, dependsOn: [], events: [], commands: [], ...fields };
}

test('persist round-trips tasks, notices and discussion messages across reopen', t => {
  const f = fixture(t);
  const store = f.open();
  const record = task({ status: 'review', kind: 'discussion' });
  let notices = 0;
  store.changes.on('notice', () => notices++);
  const before = store.revision;
  store.persist(record, true, { key: 'r/question', speaker: '反重力', text: 'why?' });
  assert.notEqual(store.revision, before);
  assert.equal(notices, 1);
  assert.equal(record.delivery, 'pending');
  assert.match(record.noticeId, /^[0-9a-f-]{36}$/);
  store.close();

  const reopened = f.open();
  const loaded = reopened.tasks.get(record.id);
  assert.equal(loaded.noticeId, record.noticeId);
  assert.deepEqual(reopened.db.prepare('SELECT task_id, status, delivered FROM notices').all().map(r => ({ ...r })),
    [{ task_id: record.id, status: 'review', delivered: 0 }]);
  const detail = reopened.view(loaded, true);
  assert.deepEqual(detail.discussion.map(m => [m.speaker, m.body, m.actor]), [['反重力', 'why?', 'main']]);
});

test('persist rolls back in-memory notice fields when the write fails', t => {
  const store = fixture(t).open();
  const record = task();
  store.persist(record);
  const snapshot = { updated: record.updated, noticeId: record.noticeId, delivery: record.delivery };
  record.origin = null; // Violates NOT NULL on the notices table.
  assert.throws(() => store.persist(record, true));
  assert.deepEqual({ updated: record.updated, noticeId: record.noticeId, delivery: record.delivery }, snapshot);
});

test('write locks conflict on the same or nested directories only', t => {
  const store = fixture(t).open();
  const owner = task({ cwd: '/repo/app', lease: true });
  for (const record of [owner]) store.persist(record);
  const blockers = record => store.writeBlockers(record).map(r => r.id);
  assert.deepEqual(blockers(task({ cwd: '/repo/app' })), [owner.id]);
  assert.deepEqual(blockers(task({ cwd: '/repo/app/src' })), [owner.id]);
  assert.deepEqual(blockers(task({ cwd: '/repo' })), [owner.id]);
  assert.deepEqual(blockers(task({ cwd: '/repo/application' })), []);
  assert.deepEqual(blockers(task({ cwd: '/repo/app', mode: 'read' })), []);
  // A read task never holds the write lock even with a lease.
  store.persist(task({ cwd: '/other', mode: 'read', lease: true }));
  assert.deepEqual(blockers(task({ cwd: '/other' })), []);
});

test('waitInfo explains upstream, write lock, delegate and concurrency waits in priority order', t => {
  const store = fixture(t).open();
  store.maxConcurrent = 1;
  const upstream = task({ status: 'running', lease: true, cwd: '/a' });
  store.persist(upstream);
  const downstream = task({ dependsOn: [upstream.id], cwd: '/a' });
  assert.equal(store.waitInfo(downstream).kind, 'upstream');
  for (const [status, kind] of [['blocked', 'upstream_blocked'], ['waiting_user', 'upstream_blocked'],
    ['host', 'upstream_blocked'], ['cancelled', 'upstream_cancelled']]) {
    upstream.status = status;
    assert.equal(store.waitInfo(downstream).kind, kind, status);
  }
  assert.deepEqual(store.waitInfo(task({ dependsOn: ['nope'] })),
    { kind: 'upstream_blocked', blockers: [{ id: 'nope', label: 'nope', status: 'missing' }] });
  const foreign = task({ origin: '99999999-2222-4333-8444-555555555555', status: 'done' });
  store.persist(foreign);
  assert.equal(store.waitInfo(task({ dependsOn: [foreign.id] })).kind, 'upstream_blocked');

  upstream.status = 'running';
  const locked = store.waitInfo(task({ cwd: '/a/b' }));
  assert.equal(locked.kind, 'write_lock');
  assert.deepEqual(locked.blockers.map(b => [b.id, b.cwd]), [[upstream.id, '/a']]);
  assert.equal(store.waitInfo(task({ cwd: '/z', awaitingDelegate: true })).kind, 'awaiting_delegate');
  assert.deepEqual(store.waitInfo(task({ cwd: '/z' })), { kind: 'concurrency', blockers: [{ id: upstream.id, label: upstream.title, status: 'running' }] });
  store.maxConcurrent = 2;
  assert.equal(store.waitInfo(task({ cwd: '/z' })), null);
  assert.equal(store.waitInfo(task({ status: 'running' })), null);
});

test('board filters by status, query words and workspace boundary', t => {
  const store = fixture(t).open();
  const records = [
    task({ title: 'Fix login', status: 'running', cwd: '/w/app' }),
    task({ title: 'Review API', status: 'review', cwd: '/w/app/api', model: 'gpt-6-luna' }),
    task({ title: 'Old work', status: 'done', cwd: '/w/application' }),
    task({ title: 'Stuck', status: 'blocked', cwd: '/x' }),
  ];
  for (const record of records) store.persist(record);
  const titles = args => store.board(args).tasks.map(r => r.title).sort();
  assert.deepEqual(titles({ filter: 'active' }), ['Fix login']);
  assert.deepEqual(titles({ filter: 'attention' }), ['Review API', 'Stuck']);
  assert.deepEqual(titles({ filter: 'done' }), ['Old work']);
  assert.deepEqual(titles({ query: 'LUNA review' }), ['Review API']);
  assert.deepEqual(titles({ query: 'luna login' }), []);
  assert.deepEqual(titles({ workspace: '/w/app' }), ['Fix login', 'Review API']);
  const board = store.board({ limit: 1 });
  assert.equal(board.total, 4);
  assert.equal(board.filteredTotal, 4);
  assert.equal(board.tasks.length, 1);
  assert.equal(board.tasks[0].status === 'done', false, 'finished tasks sort last');
  assert.deepEqual(board.workspaces, ['/w/app', '/w/app/api', '/w/application', '/x']);
});

const usage = (n, modelContextWindow = 100000) => ({ totalTokens: 9 * n, inputTokens: 6 * n, cachedInputTokens: 2 * n,
  cacheWriteInputTokens: n, outputTokens: 3 * n, reasoningOutputTokens: n, modelContextWindow });
const tokens = n => { const { modelContextWindow, ...counts } = usage(n); return counts; };
const sample = (turnId, total, last, modelContextWindow = 100000) => ({ turnId,
  tokenUsage: { total: tokens(total), last: tokens(last), modelContextWindow } });

test('token usage uses incremental thread totals across replay, resume and legacy counter resets', t => {
  const f = fixture(t), store = f.open();
  const record = task({ turns: 0 });
  const sol = record.model, luna = 'gpt-6-luna';
  store.recordUsage(record, sample('first', 1, 1), { first: true });
  store.recordUsage(record, sample('first', 3, 2));
  store.recordUsage(record, sample('first', 3, 2));
  assert.equal(store.recordUsage(record, sample('first', 1, 1)), false);
  store.persist(record);
  store.close();

  const reopened = f.open(), loaded = reopened.tasks.get(record.id);
  loaded.model = luna;
  reopened.recordUsage(loaded, sample('first', 3, 2), { replay: true });
  reopened.recordUsage(loaded, sample('second', 5, 2, 32000));
  assert.deepEqual(loaded.usage, usage(5, 32000));
  assert.deepEqual(loaded.modelUsage[sol].usage, usage(3));
  assert.deepEqual(loaded.modelUsage[luna].usage, usage(2, 32000));
  reopened.recordUsage(loaded, sample('third', 7, 7, 32000), { first: true, resumed: true });
  reopened.recordUsage(loaded, sample('third', 8, 1, 32000));
  assert.deepEqual(reopened.view(loaded).usage, usage(13, 32000));
  assert.deepEqual(reopened.view(loaded, true).modelUsage[luna].usage, usage(10, 32000));
});

test('graph and board stats cover all members and the unpaginated filtered view', t => {
  const store = fixture(t).open();
  const sol = 'gpt-6.2-sol', luna = 'gpt-6-luna';
  const parent = task({ cwd: '/repo', status: 'done', durationMs: 2, turns: 1, difficulty: 'standard' });
  const first = task({ cwd: '/repo', graphId: 'batch', status: 'done', dependsOn: [parent.id], model: luna,
    difficulty: 'simple', durationMs: 30, usage: usage(3), modelUsage: {
      [sol]: { turns: 1, durationMs: 10, usage: usage(1) }, [luna]: { turns: 1, durationMs: 20, usage: usage(2) },
    } });
  const second = task({ cwd: '/repo/sub', graphId: 'batch', status: 'blocked', difficulty: 'hard', durationMs: 6 });
  const foreign = task({ cwd: '/other', origin: 'foreign', graphId: 'batch', status: 'queued' });
  for (const record of [parent, first, second, foreign]) store.persist(record);
  const graph = store.graphs().find(g => g.origin === origin);
  assert.deepEqual(graph.externalNodes.map(n => n.id), [parent.id]);
  assert.deepEqual(graph.stats, { total: 2, statuses: { done: 1, blocked: 1 }, durationMs: 36, usage: tokens(3),
    models: { [sol]: { tasks: 2, turns: 1, durationMs: 16, usage: tokens(1) },
      [luna]: { tasks: 1, turns: 1, durationMs: 20, usage: tokens(2) } }, difficulties: { simple: 1, hard: 1 } });
  const board = store.board({ workspace: '/repo', filter: 'done', limit: 1, offset: 1, includeGraphs: false });
  assert.equal(board.tasks.length, 1);
  assert.equal(board.stats.global.total, 4);
  assert.equal(board.stats.global.durationMs, 38);
  assert.deepEqual(board.stats.global.usage, tokens(3));
  assert.deepEqual(board.stats.global.difficulties, { standard: 1, simple: 1, hard: 1, unknown: 1 });
  assert.equal(board.stats.filtered.total, 2);
  assert.equal(board.stats.filtered.durationMs, 32);
  assert.deepEqual(board.stats.filtered.models[sol], { tasks: 2, turns: 2, durationMs: 12, usage: tokens(1) });
  assert.deepEqual(store.board({ query: 'missing' }).stats.filtered.usage, tokens(0));
});

test('board timeline aggregates local creation dates before pagination and keeps the latest 14 active days per scope', t => {
  const store = fixture(t).open();
  const at = (day, hour = 0) => new Date(2026, 0, day, hour, 15).toISOString();
  for (const record of [
    task({ created:at(3), durationMs:110, usage:usage(100), cwd:'/repo', status:'done' }),
    task({ created:at(3, 23), durationMs:80, usage:usage(200), cwd:'/repo/sub', status:'done' }),
    task({ created:at(3, 12), durationMs:10, usage:usage(5), cwd:'/other', status:'done' }),
    task({ created:at(5), durationMs:5, usage:usage(1), cwd:'/repo', status:'queued' }),
  ]) store.persist(record);
  const options = { workspace:'/repo', filter:'done', limit:1, offset:1, includeGraphs:false };
  const board = store.board(options);
  assert.equal(board.tasks.length, 1);
  assert.deepEqual(board.stats.timeline, {
    global:[
      { date:'2026-01-03', total:3, durationMs:200, usage:tokens(305) },
      { date:'2026-01-05', total:1, durationMs:5, usage:tokens(1) },
    ],
    filtered:[{ date:'2026-01-03', total:2, durationMs:190, usage:tokens(300) }],
  });
  assert.deepEqual(board.stats.timeline.filtered[0].usage, board.stats.filtered.usage);
  assert.equal(board.stats.timeline.filtered[0].total, board.stats.filtered.total);
  for (let day = 6; day <= 19; day++) store.persist(task({ created:at(day), status:'queued', cwd:'/other' }));
  const recent = store.board(options).stats.timeline;
  assert.equal(recent.global.length, 14);
  assert.equal(recent.global[0].date, '2026-01-06');
  assert.equal(recent.global.at(-1).date, '2026-01-19');
  assert.deepEqual(recent.filtered, board.stats.timeline.filtered);
  const all = store.board().stats.timeline;
  assert.deepEqual(all.global, all.filtered);
  assert.deepEqual(store.board({ query:'missing' }).stats.timeline.filtered, []);
});

test('diff files and line counts survive truncation, persistence and a new snapshot', t => {
  const f = fixture(t), store = f.open();
  const record = task({ cwd: '/repo' });
  recordFileChanges(record, 'one', [
    { path: '/repo/missing.txt', kind: { type: 'add' }, diff: 'hello\n+world\n' },
    { path: '/repo/old name.txt', kind: { type: 'update', move_path: '/repo/new name.txt' }, diff: '@@ -1 +1 @@\n--- a\n+++ b\n' },
  ]);
  assert.match(record.diff, /\+\+world/);
  assert.deepEqual(record.changedFiles, [
    { path: 'missing.txt', kind: 'add', additions: 2, deletions: 0 },
    { path: 'new name.txt', kind: 'rename', additions: 1, deletions: 1 },
  ]);
  const diff = 'diff --git a/long.txt b/long.txt\n--- /dev/null\n+++ b/long.txt\n@@ -0,0 +1 @@\n+' + 'x'.repeat(131072) + '\n' +
    'diff --git a/short.txt b/short.txt\n--- a/short.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-text\n';
  recordDiff(record, 'one', diff);
  store.persist(record);
  store.close();
  const reopened = f.open(), loaded = reopened.tasks.get(record.id);
  const detail = reopened.view(loaded, true);
  assert.equal(detail.diff, diff.slice(0, 131072));
  assert.equal(detail.diffTruncated, true);
  assert.deepEqual(detail.changedFiles, [
    { path: 'long.txt', kind: 'add', additions: 1, deletions: 0 },
    { path: 'short.txt', kind: 'delete', additions: 0, deletions: 1 },
  ]);
  const summary = reopened.view(loaded);
  assert.equal(summary.changedFilesCount, 2);
  assert.equal(summary.diff, undefined);
  recordDiff(loaded, 'two', '');
  assert.deepEqual([loaded.diff, loaded.diffTruncated, loaded.changedFiles], ['', false, []]);
});

test('retentionDays parses the environment value with a safe default', () => {
  assert.equal(retentionDays(undefined), defaultRetentionDays);
  assert.equal(retentionDays(''), defaultRetentionDays);
  assert.equal(retentionDays('7'), 7);
  assert.equal(retentionDays('0'), 0);
  assert.equal(retentionDays('0.5'), 0.5);
  assert.equal(retentionDays('-1'), defaultRetentionDays);
  assert.equal(retentionDays('soon'), defaultRetentionDays);
});

test('prune removes old finished tasks with their notices and messages, keeping referenced upstreams', t => {
  const f = fixture(t);
  const store = f.open();
  const at = Date.parse('2026-06-01T00:00:00Z');
  const old = new Date(at - 40 * day).toISOString(), recent = new Date(at - 5 * day).toISOString();
  const persistAt = (record, updated, ...rest) => { store.persist(record, ...rest); record.updated = updated;
    store.db.prepare('UPDATE tasks SET body=? WHERE id=?').run(JSON.stringify(record), record.id); };
  const oldDone = task({ status: 'done', kind: 'discussion' });
  persistAt(oldDone, old, true, { key: 'k', speaker: 'Astra Max', text: 'reply' });
  const oldCancelled = task({ status: 'cancelled' });
  persistAt(oldCancelled, old);
  const recentDone = task({ status: 'done' });
  persistAt(recentDone, recent);
  const oldBlocked = task({ status: 'blocked' });
  persistAt(oldBlocked, old);
  const neededUpstream = task({ status: 'done' });
  persistAt(neededUpstream, old);
  const waiting = task({ status: 'queued', dependsOn: [neededUpstream.id] });
  persistAt(waiting, old);
  const finishedDownstream = task({ status: 'done', dependsOn: [oldCancelled.id] });
  persistAt(finishedDownstream, old);

  assert.equal(store.prune(0, at), 0, '0 disables pruning');
  const ids = store.pruneCandidates(30, at).map(r => r.id).sort();
  assert.deepEqual(ids, [oldDone.id, oldCancelled.id, finishedDownstream.id].sort());
  let changes = 0;
  store.changes.on('change', () => changes++);
  assert.equal(store.prune(30, at), 3);
  assert.equal(changes, 1);
  assert.deepEqual([...store.tasks.keys()].sort(), [recentDone.id, oldBlocked.id, neededUpstream.id, waiting.id].sort());
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM notices WHERE task_id=?').get(oldDone.id).n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM discussion_messages WHERE task_id=?').get(oldDone.id).n, 0);
  assert.equal(store.waitInfo(waiting), null, 'the kept upstream still satisfies its downstream');
  assert.equal(store.prune(30, at), 0);
  store.close();
  assert.deepEqual([...f.open().tasks.keys()].sort(), [recentDone.id, oldBlocked.id, neededUpstream.id, waiting.id].sort());
});
