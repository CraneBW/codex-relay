import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
