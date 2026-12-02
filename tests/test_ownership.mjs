import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'relay-ownership-')));
process.env.CODEX_RELAY_SOCKET_DIR = base;
writeFileSync(join(base, 'context.key'), 'test'.repeat(8), { mode:0o600 });
process.on('exit', () => rmSync(base, { recursive:true, force:true }));
const { Store } = await import('../src/store.mjs');
const { Supervisor } = await import('../src/supervisor.mjs');
const { sign, signAdoption, signConversationAdoption } = await import('../src/context.mjs');
const [a,b,c,d] = ['aaaaaaaa','bbbbbbbb','cccccccc','dddddddd'].map(prefix => prefix + '-bbbb-4ccc-8ddd-eeeeeeeeeeee');

function fixture(t) {
  const dir = mkdtempSync(join(base, 'case-'));
  const ws = join(dir, 'ws'), outside = join(dir, 'outside');
  mkdirSync(ws); mkdirSync(outside);
  let store, supervisor, tick = 0;
  function open() {
    store = new Store(dir);
    store.maxConcurrent = 0; // Keep all synthetic jobs in the scheduler's queue.
    supervisor = new Supervisor(store);
  }
  open();
  t.after(() => store.close());
  const ctx = (origin, roots = [ws]) => ({ origin, roots, hostProof:sign(origin, roots) });
  return {
    ws, outside,
    get store() { return store; },
    reopen() { store.close(); open(); },
    async dispatch(origin, key, options = {}) {
      const cwd = options.cwd ?? ws;
      const result = await supervisor.dispatch({ ...ctx(origin, [cwd]), requestKey:key, title:key, goal:'check',
        mode:'read', cwd, ...options });
      if (!result.transferred && result.status === 'queued') {
        const task = store.tasks.get(result.id);
        task.created = new Date(1700000000000 + ++tick * 1000).toISOString();
        store.persist(task);
      }
      return result;
    },
    batch(origin, sourceTitle, roots = [ws]) {
      return supervisor.adopt({ ...ctx(origin, roots), scope:'conversation', sourceTitle,
        adoptionProof:signConversationAdoption(origin, roots, sourceTitle) });
    },
    single(origin, id) {
      return supervisor.adopt({ ...ctx(origin), id, adoptionProof:signAdoption(origin, [ws], id) });
    },
    inspect(origin, id) { return supervisor.inspect({ ...ctx(origin), id }); },
    done(id, old = false) {
      const task = store.tasks.get(id);
      task.status = 'done'; task.lease = false; task.threadId ??= 'thread-' + id;
      store.persist(task);
      if (old) task.updated = '2000-01-01T00:00:00.000Z';
    },
  };
}

test('a displayed title selects its original source even after reorder and restart', async t => {
  const f = fixture(t);
  const first = await f.dispatch(a, 'A', { title:'研究' });
  const other = await f.dispatch(b, 'B');
  const list = await f.batch(c);
  const label = list.candidates.find(candidate => candidate.origin === a).sourceTitle;
  assert.equal(label, '研究');
  const later = await f.dispatch(a, 'next A');
  const relabelled = await f.dispatch(b, 'next B', { title:'研究' });
  f.reopen();
  const refreshed = await f.batch(c);
  assert.notEqual(refreshed.candidates.find(candidate => candidate.origin === b).sourceTitle, label);
  const scoped = await f.batch(c, label, [f.ws, f.outside]);
  assert.equal(scoped.adoptedCount, 0, 'selection is bound to the original roots');
  const chosen = await f.batch(c, label);
  assert.equal(chosen.fromOrigin, a);
  assert.deepEqual(new Set(chosen.tasks.map(row => row.id)), new Set([first.id, later.id]));
  assert.equal(f.inspect(b, other.id).status, 'queued');
  assert.equal(f.inspect(b, relabelled.id).status, 'queued');
});

test('the batch includes arrivals before commit, preserves later dispatches and rechecks workspace membership', async t => {
  const f = fixture(t);
  const first = await f.dispatch(a, 'first');
  const pending = f.batch(b);
  const concurrent = await f.dispatch(a, 'in progress');
  const moved = await pending;
  assert.deepEqual(new Set(moved.tasks.map(row => row.id)), new Set([first.id, concurrent.id]));
  const late = await f.dispatch(a, 'after commit');
  assert.equal((await f.batch(b)).adoptedCount, 0);
  assert.equal(f.inspect(a, late.id).status, 'queued');

  const other = fixture(t);
  const original = await other.dispatch(a, 'inside');
  const attempted = other.batch(c);
  await other.dispatch(a, 'outside', { cwd:other.outside });
  await assert.rejects(attempted, /工作区之外/);
  assert.equal(other.inspect(a, original.id).id, original.id);
  assert.equal(other.store.conversationAdoption(c), undefined);
});

test('the original dispatch receipt survives ownership, key collision, retry and restart', async t => {
  const f = fixture(t);
  const parent = await f.dispatch(a, 'parent');
  const child = await f.dispatch(a, 'child', { dependsOn:['parent'] });
  const target = await f.dispatch(b, 'child');
  f.single(b, parent.id);
  f.single(b, child.id);
  f.reopen();
  assert.notEqual(f.store.tasks.get(child.id).requestKey, 'child');
  const retried = await f.dispatch(a, 'child', { dependsOn:['parent'] });
  assert.deepEqual(retried, { id:child.id, requestKey:'child', transferred:true });
  await assert.rejects(f.dispatch(a, 'child', { goal:'different', dependsOn:['parent'] }), /新的 requestKey/);
  assert.throws(() => f.inspect(a, child.id), /没有这项派单/);
  assert.equal((await f.dispatch(b, 'child')).id, target.id);
  assert.equal(f.store.tasks.size, 3);
});

test('history remains read-only through repeated adoptions and respects the authorized project at each hop', async t => {
  const f = fixture(t);
  const former = await f.dispatch(a, 'completed'); f.done(former.id);
  const elsewhere = await f.dispatch(a, 'other project', { cwd:f.outside }); f.done(elsewhere.id);
  const active = await f.dispatch(a, 'still open');
  const first = await f.batch(b);
  assert.deepEqual(first.history.map(row => row.id), [former.id]);
  const second = await f.batch(c, undefined, [f.ws, f.outside]);
  assert.deepEqual(second.tasks.map(row => row.id), [active.id]);
  assert.deepEqual(second.history.map(row => row.id), [former.id]);
  assert.equal(second.history[0].threadId, 'thread-' + former.id);
  assert.throws(() => f.inspect(c, former.id), /没有这项派单/);
  assert.equal((await f.batch(c, undefined, [f.outside])).history.length, 0);
  f.single(d, former.id);
  assert.equal((await f.batch(c)).historyCount, 0, 'a separate owner is not part of the old read-only grant');
});

test('retention trims partial bindings and releases the target when the last recorded task expires', async t => {
  const f = fixture(t);
  const history = await f.dispatch(a, 'history'); f.done(history.id, true);
  const active = await f.dispatch(a, 'active');
  await f.batch(b);
  assert.equal(f.store.prune(30), 1);
  assert.deepEqual(f.store.conversationAdoption(b).historyIds, []);
  assert.deepEqual(f.store.conversationAdoption(b).taskIds, [active.id]);
  f.done(active.id, true);
  assert.equal(f.store.prune(30), 1);
  assert.equal(f.store.conversationAdoption(b), undefined);
  const next = await f.dispatch(c, 'new source');
  assert.equal((await f.batch(b)).tasks[0].id, next.id);
});

test('older adoption identities and pruned bindings migrate without losing active tasks', async t => {
  const f = fixture(t);
  const sent = await f.dispatch(a, 'legacy');
  f.single(b, sent.id);
  const row = f.store.tasks.get(sent.id);
  delete row.originalRequestKey; // Old versions only wrote this field on collisions.
  f.store.persist(row);
  f.store.db.exec("DROP TABLE adoption_choices; ALTER TABLE conversation_adoptions DROP COLUMN workspace; ALTER TABLE conversation_adoptions DROP COLUMN history_owners");
  f.store.db.prepare('INSERT INTO conversation_adoptions(target,source,title,task_ids,history_ids) VALUES(?,?,?,?,?)')
    .run(c, a, 'expired', '["pruned"]', '[]');
  f.reopen();
  assert.deepEqual(await f.dispatch(a, 'legacy'), { id:sent.id, requestKey:'legacy', transferred:true });
  assert.equal(f.store.conversationAdoption(c), undefined);
  assert.equal((await f.batch(c)).tasks[0].id, sent.id);
});

test('a pruned source cannot donate its previously offered label to another conversation', async t => {
  const f = fixture(t);
  const old = await f.dispatch(a, 'first', { title:'核对' });
  await f.dispatch(b, 'second');
  await f.batch(c);
  f.done(old.id, true);
  f.store.prune(30);
  const latest = await f.dispatch(b, 'third', { title:'核对' });
  const result = await f.batch(c, '核对');
  assert.equal(result.adoptedCount, 0);
  const newTitle = result.candidates.find(candidate => candidate.origin === b).sourceTitle;
  assert.notEqual(newTitle, '核对');
  assert.equal(f.inspect(b, latest.id).id, latest.id);
  assert.equal((await f.batch(c, newTitle)).fromOrigin, b);
});
