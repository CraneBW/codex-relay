import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { backupRelay, restoreRelay } from '../src/recovery.mjs';
import { Store } from '../src/store.mjs';
import { Supervisor } from '../src/supervisor.mjs';
import { createWorktree, planWorktree, worktreeCwd } from '../src/worktrees.mjs';

const script = fileURLToPath(new URL('../scripts/recovery.mjs', import.meta.url));
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-r26-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'source'), socket = join(root, 'socket'), repo = join(root, 'repo');
  for (const dir of [data, socket, repo]) mkdirSync(dir);
  const env = { ...process.env, HOME: root, CODEX_HOME: join(root, 'codex'), CODEX_RELAY_DATA: data,
    CODEX_RELAY_SOCKET_DIR: socket, CODEX_RELAY_CODEX: join(root, 'fake-codex'), CODEX_RELAY_SSH: join(root, 'fake-ssh'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const cli = (expected, ...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args],
      { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, expected, JSON.stringify([r.error?.message, r.stderr, r.stdout]));
    return expected === 1 ? r.stderr : JSON.parse(r.stdout);
  };
  const archive = join(root, 'backup'), target = join(root, 'restored');
  return { root, data, socket, repo, env, cli, archive, target,
    restore: ['restore', '--from', archive, '--to', target] };
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
  '-c', 'user.name=Fixture', '-c', 'user.email=f@localhost', ...args], { encoding: 'utf8' }).trimEnd();
const owner = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const record = (id, cwd, extra = {}) => ({ id, origin: owner, requestKey: id, title: id, cwd, status: 'queued',
  kind: 'execution', mode: 'write', lease: false, created: '2026-01-17T01:00:00Z', dependsOn: [], events: [], ...extra });

test('backup of a live WAL and staged CLI restore preserve active tasks, associated data and unfinished Git work', t => {
  const f = fixture(t);
  git(f.repo, 'init', '-q');
  writeFileSync(join(f.repo, 'result'), 'base\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'base');
  const store = new Store(f.data);
  try {
    store.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    const work = record('retained', f.repo, { worktree: true, repoRoot: f.repo, status: 'review',
      goal: 'preserve my work', model: 'gpt-6.2-sol', effort: 'high',
      originalOrigin: 'prior-owner', delegateOrigin: 'delegate', threadId: 'thread-found', lease: true });
    planWorktree(work, store.worktreesDir);
    createWorktree(work);
    writeFileSync(join(work.worktreePath, 'result'), 'staged\n');
    git(work.worktreePath, 'add', 'result');
    writeFileSync(join(work.worktreePath, 'result'), 'unfinished\n');
    writeFileSync(join(work.worktreePath, 'new.bin'), Buffer.from([0, 1, 255]));
    const readOnly = join(work.worktreePath, 'read-only');
    mkdirSync(readOnly);
    writeFileSync(join(readOnly, 'evidence'), 'retained');
    chmodSync(readOnly, 0o555);
    store.persist(work, true, { key: 'turn/message', speaker: 'owner', text: 'review this' });
    const active = record('active', '/remote/project', { host: 'build-host', status: 'running',
      threadId: 'thread-gone', turnId: 'turn-r', lease: true, pid: 123456, birth: 'source-only', runKey: 'recover-run',
      events: [{ type: 'started', at: '2026-01-17T01:00:01Z' }] });
    store.persist(active);
    const diff = 'retained\0diff\ud800';
    store.db.prepare('INSERT INTO task_diffs VALUES(?,?,?)').run(work.id, Buffer.from(diff, 'utf16le'), 123);
    store.db.prepare('INSERT INTO conversation_adoptions(target,source,title,task_ids,history_ids) VALUES(?,?,?,?,?)').run(
      owner, 'prior-owner', 'work', JSON.stringify([work.id]), '[]');
    store.db.prepare('INSERT INTO adoption_choices(target,workspace,title_hash,source) VALUES(?,?,?,?)')
      .run(owner, JSON.stringify([f.repo]), 'a'.repeat(64), '');
    assert.ok(statSync(join(f.data, 'tasks.sqlite-wal')).size > 0);

    const receipt = f.cli(0, 'backup', '--out', f.archive);
    assert.deepEqual(receipt.activeTaskIds, [active.id]);
    assert.equal(receipt.database.counts.tasks, 2);
    assert.equal(receipt.database.counts.adoption_choices, 1);
    assert.equal(receipt.worktrees[0].state, 'captured');

    const args = f.restore;
    const drill = f.cli(0, ...args, '--dry-run');
    assert.equal(drill.mode, 'dry-run');
    assert.ok(!existsSync(f.target));
    assert.deepEqual(drill.history.map(x => x.state), ['unchecked', 'unchecked']);
    assert.deepEqual(readdirSync(f.root).filter(name => name.startsWith('.relay-')), []);

    // The fake Codex and SSH endpoints only implement initialize and read-only thread/read.
    writeFileSync(f.env.CODEX_RELAY_CODEX, `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const { method, id, params } = JSON.parse(line);
  if (method === 'initialized') return;
  if (process.env.RELAY_FIXTURE_RPC_LOG) require('node:fs').appendFileSync(process.env.RELAY_FIXTURE_RPC_LOG, method+'\\n');
  let result, error;
  if (method === 'initialize') result = {};
  else if (method === 'thread/resume') result = { instructionSources:[], thread: { id: params.threadId, cwd: process.env.RELAY_FIXTURE_OLD_CWD } };
  else if (method === 'thread/read' && params.includeTurns === false) {
    if (params.threadId === 'thread-found') result = { thread: { id: params.threadId } };
    else error = { message: 'no rollout found for ' + params.threadId };
  } else error = { message: 'unexpected request ' + method };
  console.log(JSON.stringify({ id, result, error }));
});
`, { mode: 0o700 });
    writeFileSync(f.env.CODEX_RELAY_SSH, '#!/bin/sh\nprintf "CODEX_RELAY_CWD Lwo=\\n"\nexec "$CODEX_RELAY_CODEX"\n', { mode: 0o700 });
    const restored = f.cli(2, ...args, '--check-history', 'local', '--check-history', 'build-host');
    assert.equal(restored.mode, 'restored');
    assert.deepEqual(restored.history.map(r => [r.target, r.threadId, r.state]), [
      ['build-host', active.threadId, 'missing'], ['local', work.threadId, 'found']]);
    assert.match(restored.history[0].detail, /thread-gone/);
    assert.equal(JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE id=?').get(active.id).body).pid, active.pid);

    const recovered = new Store(f.target);
    try {
      const running = recovered.tasks.get(active.id), tree = recovered.tasks.get(work.id);
      assert.deepEqual(running, { ...store.tasks.get(active.id), pid: null, birth: null, commands: [] });
      assert.deepEqual(recovered.conversationAdoption(owner), store.conversationAdoption(owner));
      assert.deepEqual(recovered.db.prepare('SELECT * FROM adoption_choices').all(), store.db.prepare('SELECT * FROM adoption_choices').all());
      assert.deepEqual(recovered.db.prepare('SELECT * FROM notices').all(), store.db.prepare('SELECT * FROM notices').all());
      assert.deepEqual(recovered.db.prepare('SELECT * FROM discussion_messages').all(), store.db.prepare('SELECT * FROM discussion_messages').all());
      assert.equal(recovered.readDiff(tree), diff);
      for (const key of ['origin', 'originalOrigin', 'delegateOrigin', 'threadId', 'noticeId', 'status', 'lease'])
        assert.equal(tree[key], work[key]);
      assert.equal(worktreeCwd(tree), tree.worktreePath);
      assert.equal(git(tree.worktreePath, 'status', '--porcelain=v1'), git(work.worktreePath, 'status', '--porcelain=v1'));
      assert.equal(git(tree.worktreePath, 'show', ':result'), 'staged');
      assert.equal(readFileSync(join(tree.worktreePath, 'result'), 'utf8'), 'unfinished\n');
      assert.deepEqual(readFileSync(join(tree.worktreePath, 'new.bin')), Buffer.from([0, 1, 255]));
      assert.equal(statSync(join(tree.worktreePath, 'read-only')).mode & 0o777, 0o555);
      assert.throws(() => new Supervisor(recovered).newAcceptanceAttempt(tree), /skip/);
      assert.equal(readFileSync(join(f.repo, 'result'), 'utf8'), 'base\n');
    } finally { recovered.close(); }
    const rpcLog = join(f.root, 'resume-methods');
    writeFileSync(join(f.socket, 'context.key'), 'fixture');
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { sign } from ${JSON.stringify(new URL('../src/context.mjs', import.meta.url).href)};
      import { Store } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
      import { Supervisor } from ${JSON.stringify(new URL('../src/supervisor.mjs', import.meta.url).href)};
      const s = new Store(process.env.CODEX_RELAY_DATA), task = s.tasks.get('retained');
      const manager = new Supervisor(s), cwd = task.recoveryWorktree.originalCwd, roots = [cwd];
      const caller = origin => ({ origin, roots, hostProof: sign(origin, roots) });
      const retry = await manager.dispatch({ ...caller(task.origin), cwd, title: task.title,
        goal: task.goal, worktree: true, requestKey: task.requestKey });
      assert.equal(retry.id, task.id);
      const visible = await manager.adopt({ ...caller('ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee'), includeRemote: false });
      assert.equal(visible.sessions[0].pendingTasks[0].id, task.id);
      task.status = 'starting';
      await manager.execute(task);
      console.log(JSON.stringify(task.result));
      s.close();`], { encoding: 'utf8', timeout: 10000,
      env: { ...f.env, CODEX_RELAY_DATA: f.target, RELAY_FIXTURE_OLD_CWD: work.worktreePath, RELAY_FIXTURE_RPC_LOG: rpcLog } });
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(JSON.parse(probe.stdout).evidence, /会话目录与恢复副本不符/);
    assert.deepEqual(readFileSync(rpcLog, 'utf8').trim().split('\n'), ['initialize', 'thread/resume']);
  } finally {
    store.close();
    for (const data of [f.data, f.target]) {
      const readOnly = join(data, 'worktrees', 'retained', 'read-only');
      if (existsSync(readOnly)) chmodSync(readOnly, 0o700);
    }
  }
});

test('existing files, databases, symlinks, busy data/runtime locks and a listening worker forbid publication', async t => {
  const f = fixture(t);
  new Store(f.data).close();
  await backupRelay({ dataDir: f.data, out: f.archive });
  const restore = options => restoreRelay({ from: f.archive, to: f.target, socketDir: f.socket, ...options });
  mkdirSync(f.target);
  const unrelated = join(f.target, 'tasks.sqlite');
  writeFileSync(unrelated, 'keep my file');
  await assert.rejects(restore(), /already exists/);
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep my file');
  const dataLock = new DatabaseSync(join(f.target, 'data.lock.sqlite'));
  try {
    dataLock.exec('BEGIN EXCLUSIVE');
    await assert.rejects(restore(), /lock is busy/);
  } finally { dataLock.close(); }
  const occupied = join(f.root, 'occupied');
  renameSync(f.target, occupied);
  symlinkSync(occupied, f.target);
  await assert.rejects(restore(), /already exists/);
  assert.equal(readFileSync(join(occupied, 'tasks.sqlite'), 'utf8'), 'keep my file');
  unlinkSync(f.target);
  const lock = new DatabaseSync(join(f.socket, 'worker.lock.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    await assert.rejects(restore(), /lock is busy/);
    assert.ok(!existsSync(f.target));
  } finally { lock.close(); }
  const server = net.createServer(socket => socket.end());
  server.listen(join(f.socket, 'events.sock'));
  await once(server, 'listening');
  try { await assert.rejects(restore(), /worker is listening/); }
  finally { await new Promise(resolve => server.close(resolve)); }
  assert.ok(!existsSync(f.target));
  await assert.rejects(backupRelay({ dataDir: f.data, out: f.archive }), /already exists/);
  await assert.rejects(backupRelay({ dataDir: f.data, out: join(f.data, 'nested') }), /outside/);
});

test('damaged backup, inconsistent manifest and unexpected SQLite sidecars leave no partial target', t => {
  const f = fixture(t);
  new Store(f.data).close();
  f.cli(0, 'backup', '--out', f.archive);
  const receiptPath = join(f.archive, 'backup.json'), receipt = JSON.parse(readFileSync(receiptPath));
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, activeTaskIds: ['bogus'] }));
  assert.match(f.cli(1, ...f.restore), /differs from the database/);
  writeFileSync(receiptPath, JSON.stringify(receipt));
  writeFileSync(join(f.archive, 'tasks.sqlite-wal'), 'ignored dangerous sidecar');
  assert.match(f.cli(1, ...f.restore), /Unexpected file/);
  rmSync(join(f.archive, 'tasks.sqlite-wal'));
  writeFileSync(join(f.archive, 'tasks.sqlite'), 'damaged');
  assert.match(f.cli(1, ...f.restore), /SHA-256/);
  assert.ok(!existsSync(f.target));
  assert.deepEqual(readdirSync(f.root).filter(name => name.startsWith('.relay-')), []);
});

test('restore retains the old schema and records until Store performs its normal migration', t => {
  const f = fixture(t);
  const store = new Store(f.data);
  try {
    const legacy = store.persist(record('legacy', f.repo, { status: 'starting', threadId: 'old-thread' }));
    store.db.prepare('UPDATE tasks SET body=? WHERE id=?')
      .run(JSON.stringify({ ...legacy, diff:'+inline' }), legacy.id);
    store.db.exec('DROP INDEX reminder_notices; DROP TABLE adoption_choices; DROP TABLE conversation_adoptions; DROP TABLE task_diffs');
    const receipt = f.cli(0, 'backup', '--out', f.archive);
    assert.equal(receipt.database.schema, 'indexed-notices');
  } finally { store.close(); }
  assert.equal(f.cli(0, ...f.restore).database.schema, 'indexed-notices');
  const migrated = new Store(f.target);
  try {
    const old = migrated.tasks.get('legacy');
    assert.deepEqual([old.status, old.threadId, migrated.readDiff(old)], ['starting', 'old-thread', '+inline']);
  } finally { migrated.close(); }
});

test('a removed source data directory can be recovered at its original path', t => {
  const f = fixture(t);
  new Store(f.data).close();
  f.cli(0, 'backup', '--out', f.archive);
  renameSync(f.data, join(f.root, 'offline-source'));
  const result = f.cli(0, 'restore', '--from', f.archive, '--to', f.data);
  assert.equal(result.mode, 'restored');
  assert.equal(result.target, f.data);
});

test('staged restore catches trigger changes to diff content even when counts and task IDs match', t => {
  const f = fixture(t);
  const store = new Store(f.data);
  try {
    store.persist(record('running', f.repo, { status: 'running', pid: 999, birth: 'source' }));
    store.db.exec(`INSERT INTO task_diffs VALUES ('running','original',0);
      CREATE TRIGGER custom AFTER UPDATE OF body ON tasks BEGIN
        UPDATE task_diffs SET diff='overwritten' WHERE id=new.id; END;`);
    f.cli(0, 'backup', '--out', f.archive);
    assert.match(f.cli(1, ...f.restore), /changed associated records in task_diffs/);
    assert.ok(!existsSync(f.target));
    assert.equal(store.db.prepare('SELECT diff FROM task_diffs').get().diff, 'original');
  } finally { store.close(); }
});

test('restore verifies every file page and retained long output, including 0.4.1 uncounted outputs', async t => {
  for (const legacy of [false,true]) {
    const f=fixture(t), store=new Store(f.data);
    const full=Array.from({length:900},(_,i)=>({path:'目标/'+i,kind:'update',additions:i,deletions:0}));
    const evidence='完整交付'.repeat(4100);
    const row=record('with-pages',f.repo,{runKey:'original',status:'done',changedFiles:full,
      result:{summary:'done',outcome:'done',evidence,next:''}});
    store.persist(row);
    if (legacy) {
      const { convertFilePages }=await import('../src/file-pages.mjs');
      convertFilePages(store.db,true);
    }
    store.close();
    const receipt=f.cli(0,'backup','--out',f.archive);
    assert.equal(receipt.database.counts.task_outputs,1);
    if (legacy) {
      const file=join(f.archive,'backup.json');
      const manifest=JSON.parse(readFileSync(file));
      delete manifest.database.counts.task_outputs;
      writeFileSync(file,JSON.stringify(manifest));
    } else assert.equal(receipt.database.counts.task_file_pages,8);
    assert.equal(f.cli(0,...f.restore).database.counts.task_outputs,1);
    const restored=new Store(f.target);
    try {
      const task=restored.tasks.get(row.id);
      assert.deepEqual(restored.fileLists.full(task),full);
      assert(restored.db.prepare('SELECT body FROM task_outputs WHERE task_id=?').get(row.id).body.includes(evidence));
    } finally { restored.close(); }
  }
});

test('shared checkout and conversation-scoped messages round-trip to a private recovery root', t => {
  const f = fixture(t);
  const parent = f.env.CODEX_RELAY_HUB = join(f.root,'common');
  mkdirSync(parent);
  const central = join(parent,'worktrees');
  git(f.repo,'init','-q');
  writeFileSync(join(f.repo,'file'),'line 1\n');
  git(f.repo,'add','file'); git(f.repo,'commit','-qm','base');
  const store = new Store(f.data);
  try {
    const peer = {channel:'group',channelOwner:owner,room:'room-one'};
    const first = record('source-one',f.repo,{...peer,worktree:true,repoRoot:f.repo,status:'review'});
    planWorktree(first,central);
    createWorktree(first);
    writeFileSync(join(first.worktreePath,'file'),'saved changes\n');
    store.persist(first,true);
    const second = record('source-two',f.repo,{...peer,mode:'read'});
    store.persist(second);
    store.savePeerMessage(first,'send-one',second.id,'verified payload');
    const backup = f.cli(0,'backup','--out',f.archive);
    assert.equal(backup.worktrees.length,1);
    assert.equal(backup.database.counts.peer_messages,1);
    f.cli(0,...f.restore);
    const copy = new Store(f.target);
    try {
      assert.equal(copy.tasks.get(first.id).worktreePath,join(f.target,'worktrees',first.id));
      assert.equal(readFileSync(join(copy.tasks.get(first.id).worktreePath,'file'),'utf8'),'saved changes\n');
      assert.equal(copy.db.prepare('SELECT text FROM peer_messages WHERE recipient=?').get(second.id).text,'verified payload');
    } finally { copy.close(); }
  } finally { store.close(); }
});
