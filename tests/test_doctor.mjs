import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const day = 86400000;

// Runs doctor from a copy of the sources so --fix never rebuilds or touches the real checkout.
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-doctor-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'plugin'), socketDir = join(dir, 'socket'), data = join(dir, 'data');
  for (const name of ['src', 'scripts', 'package.json']) cpSync(join(repo, name), join(root, name), { recursive: true });
  mkdirSync(socketDir, { mode: 0o700 });
  mkdirSync(data);
  const env = { ...process.env, CODEX_RELAY_SOCKET_DIR: socketDir, CODEX_RELAY_DATA: data,
    CODEX_RELAY_CODEX: process.execPath, CODEX_RELAY_AGENTAPI: process.execPath, CODEX_RELAY_RETENTION_DAYS: '30' };
  const run = (...flags) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'scripts', 'doctor.mjs'), ...flags],
    { encoding: 'utf8', timeout: 20000, env });
  return { dir, root, socketDir, data, env, run };
}

async function seed(data, env) {
  const script = `
    import { Store } from ${JSON.stringify(join(repo, 'src', 'store.mjs'))};
    const store = new Store(${JSON.stringify(data)});
    const old = new Date(Date.now() - 40 * ${day}).toISOString();
    const base = { origin: 'o', goal: 'g', cwd: '/w', mode: 'read', events: [], commands: [], dependsOn: [] };
    const rows = [
      { ...base, id: 'old-done', requestKey: '1', status: 'done' },
      { ...base, id: 'old-cancelled', requestKey: '2', status: 'cancelled' },
      { ...base, id: 'kept-upstream', requestKey: '3', status: 'done' },
      { ...base, id: 'waiting', requestKey: '4', status: 'queued', dependsOn: ['kept-upstream'] },
      { ...base, id: 'fresh-done', requestKey: '5', status: 'done' },
    ];
    for (const row of rows) {
      store.persist(row);
      if (row.id !== 'fresh-done') store.db.prepare("UPDATE tasks SET body=json_set(body,'$.updated',?) WHERE id=?").run(old, row.id);
    }
    store.close();`;
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script],
    { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
}

function staleSocket(path) {
  // A process that exits without unlinking its listening socket leaves this file behind.
  const result = spawnSync('python3', ['-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])', path]);
  assert.equal(result.status, 0, String(result.stderr));
}

const lines = (output, label) => output.split('\n').filter(line => line.includes('] ' + label + ' ·'));

test('doctor reports prunable tasks and a stale socket without changing anything', async t => {
  const f = fixture(t);
  await seed(f.data, f.env);
  staleSocket(join(f.socketDir, 'events.sock'));
  const result = f.run();
  assert.equal(result.status, 1, 'missing dist is a failure');
  assert.match(result.stdout, /\[FAIL\] dist · 缺少/);
  assert.match(lines(result.stdout, '套接字')[0], /\[WARN\].*连接失败/);
  assert.match(lines(result.stdout, 'SQLite')[0], /\[OK\].* MB · 8 张表 · adoption_choices=0，conversation_adoptions=0，.*task_diffs=0，task_file_pages=0，task_outputs=0，tasks=5/);
  assert.match(lines(result.stdout, '任务保留期')[0], /\[WARN\] 任务保留期 · 2 项已结束任务超过 30 天/);
  assert.ok(lstatSync(join(f.socketDir, 'events.sock')).isSocket());
});

test('doctor --fix removes the stale socket, prunes old finished tasks and explains unfixable dist', async t => {
  const f = fixture(t);
  await seed(f.data, f.env);
  staleSocket(join(f.socketDir, 'events.sock'));
  const result = f.run('--fix');
  assert.match(result.stdout, /\[WARN\] dist · 缺少开发依赖/);
  assert.match(result.stdout, /\[FIXED\] 套接字 · 已删除/);
  assert.equal(existsSync(join(f.socketDir, 'events.sock')), false);
  assert.match(result.stdout, /\[FIXED\] 任务保留期 · 已清理 2 项已结束任务/);
  assert.equal(result.status, 1, 'dist stays failed');

  const again = f.run();
  assert.match(lines(again.stdout, 'SQLite')[0], /tasks=3/);
  assert.equal(lines(again.stdout, '任务保留期').length, 0);
  assert.match(lines(again.stdout, '套接字')[0], /\[WARN\].*尚未创建/);
});

test('doctor --fix leaves data alone while the worker holds its lock', async t => {
  const f = fixture(t);
  await seed(f.data, f.env);
  const holder = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { spawnSync } from 'node:child_process';
    const lock = new DatabaseSync(${JSON.stringify(join(f.socketDir, 'worker.lock.sqlite'))});
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ${JSON.stringify(join(f.root, 'scripts', 'doctor.mjs'))}, '--fix'],
      { encoding: 'utf8', env: process.env });
    process.stdout.write(r.stdout);
    lock.close();`], { encoding: 'utf8', env: f.env, timeout: 20000 });
  assert.match(holder.stdout, /\[OK\] 后台锁 · .*已占用/);
  assert.match(holder.stdout, /\[OK\] 任务保留期 · 后台组件运行中/);
  assert.match(lines(f.run().stdout, 'SQLite')[0], /tasks=5/);
});

test('doctor --fix cannot prune a data directory locked by a worker on a different socket', async t => {
  const f = fixture(t);
  await seed(f.data, f.env);
  const holder = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { spawnSync } from 'node:child_process';
    const lock = new DatabaseSync(${JSON.stringify(join(f.data, 'data.lock.sqlite'))});
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ${JSON.stringify(join(f.root, 'scripts', 'doctor.mjs'))}, '--fix'],
      { encoding: 'utf8', env: process.env });
    process.stdout.write(r.stdout);
    lock.close();`], { encoding: 'utf8', env: f.env, timeout: 20000 });
  assert.match(holder.stdout, /\[OK\] 任务保留期 · 数据目录已占用/);
  assert.match(lines(f.run().stdout, 'SQLite')[0], /tasks=5/);
});

test('doctor and worker preserve pending releases and unarchived worktrees together', async t => {
  const f = fixture(t);
  await seed(f.data, f.env);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(f.data, 'tasks.sqlite'));
  try {
    const insert = db.prepare('INSERT INTO tasks VALUES(?,?,?,?)');
    const updated = new Date(Date.now() - 40 * day).toISOString();
    const cases = [
      { targetReleasePending:true },
      { worktreeAcceptance:{ releasePending:true } },
      { worktree:true, worktreePath:join(f.dir,'protected'), mergeStatus:'merged' },
      { worktree:true, worktreePath:join(f.dir,'failed'), worktreeCleanupError:'failed' },
    ];
    for (const [index, fields] of cases.entries()) {
      const id = 'guarded-' + index;
      const row = { id, origin:'o', requestKey:id, goal:'g', cwd:f.dir, mode:'write', status:'done', updated,
        events:[], commands:[], dependsOn:[], ...fields };
      insert.run(id, row.origin, id, JSON.stringify(row));
    }
  } finally { db.close(); }
  const dry = f.run();
  assert.match(lines(dry.stdout, '任务保留期')[0], /· 2 项/);
  assert.match(f.run('--fix').stdout, /已清理 2 项/);
  const after = f.run();
  assert.match(lines(after.stdout, 'SQLite')[0], /tasks=7/);
  assert.equal(lines(after.stdout, '任务保留期').length, 0);
});
