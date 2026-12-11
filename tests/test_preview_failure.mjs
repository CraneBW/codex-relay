import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { WorkerClient } from '../src/worker-client.mjs';

function tempDir() {
  return realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-preview-')));
}

test('preview retries coalesce, stop at their limit and leave critical write failures visible', t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const dir = tempDir(), store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive:true, force:true }); });
  const task = { id:'stream', origin:'owner', requestKey:'key', status:'running', current:'initial', events:[] };
  store.persist(task);
  const changes = [];
  store.changes.on('storage', status => changes.push(status.degraded));
  const revision = store.revision;
  const saved = () => JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE id=?').get(task.id).body);
  store.db.exec('PRAGMA query_only=ON');
  store.preview(task);
  t.mock.timers.tick(250);
  for (let i = 0; i < 100; i++) {
    task.current = 'output ' + i;
    store.preview(task);
  }
  assert.equal(store.previewTimers.size, 1);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(4000);
  assert.equal(store.previewTimers.size, 0);
  assert.deepEqual(changes, [true]);
  assert.match(store.board({ summaryOnly:true }).storage.message, /readonly/i);
  assert.equal(store.revision, revision);
  assert.equal(saved().current, 'initial');
  assert.throws(() => store.persist(task, true), /readonly/i);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM notices').get().n, 0);

  store.db.exec('PRAGMA query_only=OFF');
  store.preview(task);
  t.mock.timers.tick(4000);
  assert.deepEqual(changes, [true, false]);
  assert.equal(store.board({ summaryOnly:true }).storage, undefined);
  assert.equal(saved().current, 'output 99');

  store.db.exec('PRAGMA query_only=ON');
  store.preview(task);
  t.mock.timers.tick(250);
  store.db.exec('PRAGMA query_only=OFF');
  task.status = 'review';
  store.persist(task, true);
  const committed = store.revision;
  assert.equal(store.previewTimers.size, 0);
  t.mock.timers.tick(10000);
  assert.equal(store.revision, committed);
  assert.equal(saved().noticeId, task.noticeId);
  assert.deepEqual(changes, [true, false, true, false]);
});

test('storage stays degraded across unrelated writes until each affected task commits or is pruned', t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const dir = tempDir(), store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive:true, force:true }); });
  const makeTask = (id, status) => ({ id, origin:'owner', requestKey:id, current:'saved', status, events:[] });
  const first = makeTask('first', 'running'), second = makeTask('second', 'done'), healthy = makeTask('healthy', 'running');
  for (const task of [first, second, healthy]) store.persist(task);
  store.db.exec(`CREATE TRIGGER simulate_failure BEFORE UPDATE ON tasks WHEN NEW.id IN ('first','second')
    AND json_extract(NEW.body,'$.current')='unsaved' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  for (const task of [first, second]) {
    task.current = 'unsaved';
    store.preview(task);
  }
  t.mock.timers.tick(250);
  const health = () => store.board({ summaryOnly:true }).storage;
  assert.equal(health().affectedTasks, 2);
  store.persist(healthy);
  assert.equal(health().affectedTasks, 2);
  first.current = 'recovered';
  store.persist(first);
  assert.equal(health().affectedTasks, 1);
  assert.equal(health().taskId, second.id);
  assert.equal(store.prune(1, Date.now() + 2 * 86400000), 1);
  assert.equal(health(), undefined);
});

test('shared preview windows publish once and isolate a rejected row without dropping other tasks', t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const dir = tempDir(), store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive:true, force:true }); });
  const makeTask = id => ({ id, origin:'owner', requestKey:id, current:'initial', status:'running', events:[] });
  const normal = makeTask('normal'), peer = makeTask('peer'), handoff = makeTask('handoff');
  for (const task of [normal, peer, handoff]) store.persist(task);
  const row = store.db.prepare('SELECT body FROM tasks WHERE id=?');
  const current = task => JSON.parse(row.get(task.id).body);
  const flush = () => t.mock.timers.tick(250);
  const preview = (task, text) => { task.current = text; store.preview(task); };
  const sequence = store.sequence;
  preview(normal, 'normal live');
  preview(peer, 'peer live');
  flush();
  assert.equal(store.sequence, sequence + 1);
  assert.equal(current(normal).current, 'normal live');
  assert.equal(current(peer).current, 'peer live');

  store.db.exec(`CREATE TRIGGER reject_one_preview BEFORE UPDATE ON tasks
    WHEN NEW.id='normal' AND json_extract(NEW.body,'$.current')='unsaved'
    BEGIN SELECT RAISE(ABORT,'rejected row'); END`);
  preview(normal, 'unsaved');
  preview(peer, 'peer proceeds');
  preview(handoff, 'handoff pending');
  handoff.status = 'review';
  store.persist(handoff, true);
  const notice = handoff.noticeId;
  flush();
  assert.equal(current(normal).current, 'normal live');
  assert.equal(current(peer).current, 'peer proceeds');
  assert.equal(current(handoff).noticeId, notice);
  assert.equal(store.board({ summaryOnly:true }).storage.taskId, normal.id);
  store.db.exec('DROP TRIGGER reject_one_preview');
  t.mock.timers.tick(1000);
  assert.equal(current(normal).current, 'unsaved');
  assert.equal(store.board({ summaryOnly:true }).storage, undefined);
});

test('worker serves board requests under a SQLite writer lock and saves buffered command output after release',
  { timeout:15000 }, async t => {
    const dir = tempDir(), socketDir = join(dir, 'ipc'), socket = join(socketDir, 'events.sock');
    const worker = spawn(process.execPath, [fileURLToPath(new URL('../sidecars/events/worker.mjs', import.meta.url))], {
      stdio:['ignore', 'ignore', 'pipe'],
      env:{ ...process.env, CODEX_RELAY_DATA:dir, CODEX_RELAY_SOCKET_DIR:socketDir, RELAY_FIXTURE:dir,
        CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py', import.meta.url)),
        CODEX_RELAY_AGENTAPI:'/usr/bin/true', CODEX_RELAY_TEMPLATES:'{}' },
    });
    const exited = once(worker, 'exit');
    const client = new WorkerClient(socket);
    let errors = '', db;
    worker.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    t.after(async () => {
      db?.close();
      client.close();
      worker.kill();
      await exited;
      rmSync(dir, { recursive:true, force:true });
    });
    async function until(read) {
      const deadline = performance.now() + 4000;
      do {
        assert.equal(worker.exitCode, null, errors);
        const value = await read();
        if (value) return value;
        await delay(20);
      } while (performance.now() < deadline);
      assert.fail('worker timed out: ' + errors);
    }
    await until(() => existsSync(socket));
    const origin = randomUUID(), roots = [dir];
    const hostProof = createHmac('sha256', readFileSync(join(socketDir, 'context.key')))
      .update(JSON.stringify([origin, roots])).digest('hex');
    const { id } = await client.request('dispatch', { origin, roots, hostProof, cwd:dir,
      requestKey:'heartbeat', title:'Heartbeat', goal:'HOLD HEARTBEAT', mode:'read' });
    db = new DatabaseSync(join(dir, 'tasks.sqlite'));
    const row = db.prepare('SELECT body FROM tasks WHERE id=?');
    const saved = () => {
      const checkpoint = JSON.parse(row.get(id).body);
      return { ...checkpoint, command:checkpoint.commands?.at(-1) ?? checkpoint.command };
    };
    await until(() => { const t = saved(); return t.status === 'running' && t.command?.status === 'inProgress'; });
    db.exec('BEGIN IMMEDIATE');
    const before = saved().command.output;
    const summary = () => client.request('board', { summaryOnly:true });
    const initial = await client.request('board', {}, AbortSignal.timeout(3000));
    const issue = initial.storage ?? (await client.request('board', { revision:initial.revision, knownRevision:initial.revision },
      AbortSignal.timeout(3000))).storage;
    assert.equal(issue.degraded, true);
    assert.equal(issue.taskId, id);
    assert.match(issue.message, /locked/i);
    assert.equal((await summary()).total, 1);
    assert.equal(saved().command.output, before);
    db.exec('ROLLBACK');
    await until(async () => !(await summary()).storage && saved().command.output.length > before.length);
    assert.match(saved().command.output, /heartbeat/);
    assert.equal(worker.exitCode, null);
    assert.match(errors, /存储降级/);
    await until(() => errors.includes('写入已恢复'));
  });
