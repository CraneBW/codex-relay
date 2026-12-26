import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectDatabase } from '../src/database-diagnostics.mjs';
import { Store } from '../src/store.mjs';
import { buildInputHashes, writeDistManifest } from '../scripts/dist-status.mjs';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function currentStore(t) {
  const store = new Store(temporary(t));
  t.after(() => store.close());
  const task = { id: 'task', origin: 'origin', requestKey: 'key', status: 'review', cwd: '/', events: [] };
  store.persist(task, true, { key: 'message', speaker: 'main', text: 'review' });
  return store;
}

test('current and five preceding SQLite layouts are recognized with their historical records and constraints', t => {
  const { db } = currentStore(t);
  const inspect = () => inspectDatabase(db);
  assert.deepEqual(inspect(), { schema: 'adoption-choices', userVersion: 0, counts: {
    adoption_choices: 0,
    conversation_adoptions: 0, discussion_messages: 1, notices: 1, peer_messages:0, task_diffs: 0,
    task_file_pages: 0, task_outputs: 0, tasks: 1,
  } });
  db.exec('DROP TABLE peer_messages; DROP TABLE task_file_pages; DROP TABLE task_outputs; DROP INDEX tasks_by_request');
  assert.deepEqual(inspect().counts, {adoption_choices:0,conversation_adoptions:0,
    discussion_messages:1,notices:1,task_diffs:0,tasks:1});
  db.exec('DROP TABLE adoption_choices; ALTER TABLE conversation_adoptions DROP COLUMN history_owners; ALTER TABLE conversation_adoptions DROP COLUMN workspace');
  assert.equal(inspect().schema, 'conversation-adoptions');
  db.exec('DROP TABLE conversation_adoptions; DROP INDEX reminder_notices');
  assert.equal(inspect().schema, 'task-diffs');
  db.exec('DROP TABLE task_diffs');
  assert.equal(inspect().schema, 'indexed-notices');
  db.exec('DROP INDEX pending_notices; DROP INDEX notices_by_task');
  assert.equal(inspect().schema, 'discussion-actors');
  db.exec('ALTER TABLE discussion_messages DROP COLUMN actor');
  assert.equal(inspect().schema, 'legacy');
  assert.equal(inspect().counts.discussion_messages, 1);
});

test('partial upgrades, incompatible versions, missing columns and incorrect index definitions identify the defect', t => {
  const { db } = currentStore(t);
  const cases = [
    ['DROP TABLE notices', /缺少必需表 notices/],
    ['DROP TABLE adoption_choices', /缺少必需表 adoption_choices/],
    ['ALTER TABLE conversation_adoptions DROP COLUMN history_owners', /缺少必需列 conversation_adoptions.history_owners/],
    ['ALTER TABLE conversation_adoptions DROP COLUMN workspace', /缺少必需列 conversation_adoptions.workspace/],
    [`DROP TABLE adoption_choices; CREATE TABLE adoption_choices(target TEXT NOT NULL, workspace TEXT NOT NULL,
      title_hash TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY(target,title_hash,workspace))`, /主键不符 adoption_choices.workspace/],
    [`ALTER TABLE conversation_adoptions DROP COLUMN workspace; ALTER TABLE conversation_adoptions ADD COLUMN workspace TEXT NOT NULL DEFAULT '[]'`,
      /默认值不符 conversation_adoptions.workspace/],
    ['DROP TABLE task_diffs', /缺少必需表 task_diffs/],
    ['DROP TABLE conversation_adoptions', /缺少必需表 conversation_adoptions/],
    ['ALTER TABLE tasks DROP COLUMN body', /缺少必需列 tasks.body/],
    ['ALTER TABLE notices DROP COLUMN attempts', /缺少必需列 notices.attempts/],
    ['DROP INDEX reminder_notices', /缺少必需索引 reminder_notices/],
    ['DROP INDEX notices_by_task', /缺少必需索引 notices_by_task/],
    ['DROP INDEX pending_notices; CREATE INDEX pending_notices ON notices(retry_at) WHERE delivered=0', /索引列或筛选条件不符 pending_notices/],
    ['DROP INDEX pending_notices; CREATE INDEX pending_notices ON notices(delivered) WHERE delivered=1', /索引列或筛选条件不符 pending_notices/],
    [`ALTER TABLE tasks RENAME TO original;
      CREATE TABLE tasks(id TEXT PRIMARY KEY, origin TEXT NOT NULL, request_key TEXT NOT NULL, body TEXT NOT NULL)`, /缺少唯一索引/],
    [`ALTER TABLE tasks RENAME TO original;
      CREATE TABLE tasks(id TEXT PRIMARY KEY, origin TEXT NOT NULL, request_key TEXT NOT NULL, body TEXT NOT NULL,
        UNIQUE(origin, request_key)) WITHOUT ROWID`, /缺少 rowid/],
    ['ALTER TABLE notices DROP COLUMN attempts; ALTER TABLE notices ADD COLUMN attempts INTEGER NOT NULL DEFAULT 3', /默认值不符 notices.attempts/],
    ['PRAGMA user_version=42', /不支持的 SQLite user_version=42/],
  ];
  for (const [sql, expected] of cases) {
    db.exec('SAVEPOINT fixture');
    db.exec(sql);
    assert.throws(() => inspectDatabase(db), expected);
    db.exec('ROLLBACK TO fixture; RELEASE fixture');
  }
});

test('rejects broken JSON, mismatched task identity and orphaned records', t => {
  const { db } = currentStore(t);
  const cases = [
    ["UPDATE tasks SET body='{'", /tasks.body JSON 损坏/],
    ["UPDATE tasks SET body=json_set(body, '$.id', 'other')", /tasks.body 与 id/],
    ["UPDATE tasks SET origin='other'", /tasks.body 与 id/],
    ["UPDATE tasks SET request_key='other'", /tasks.body 与 id/],
    ["UPDATE tasks SET body=json_set(body, '$.events', 'invalid')", /tasks.body.events/],
    ["INSERT INTO notices(id,task_id,origin,status) VALUES('orphan','missing','origin','blocked')", /notices.task_id.*不存在/],
    ['DELETE FROM notices', /与当前待处理通知不符/],
    ["UPDATE discussion_messages SET task_id='missing'", /discussion_messages.task_id.*不存在/],
    ["INSERT INTO task_diffs VALUES('missing', 'path', 0)", /task_diffs.id.*不存在/],
    ["INSERT INTO tasks SELECT 'other', origin, 'second', json_set(body, '$.id', 'other', '$.requestKey', 'second') FROM tasks", /noticeId 引用其他任务/],
    ["INSERT INTO conversation_adoptions(target,source,title,task_ids,history_ids) VALUES('target', 'source', '', '[]', '{}')", /history_ids.*损坏/],
  ];
  for (const [sql, expected] of cases) {
    db.exec('SAVEPOINT fixture');
    db.exec(sql);
    assert.throws(() => inspectDatabase(db), expected);
    db.exec('ROLLBACK TO fixture; RELEASE fixture');
  }
  db.exec(`INSERT INTO conversation_adoptions(target,source,title,task_ids,history_ids) VALUES('target', 'source', '', '[]', '["pruned-task"]');
    UPDATE tasks SET body=json_set(body,'$.status','done'); DELETE FROM notices`);
  db.prepare('INSERT INTO adoption_choices(target,workspace,title_hash,source) VALUES(?,?,?,?)')
    .run('owner', '["/project"]', 'a'.repeat(64), '');
  assert.deepEqual([inspectDatabase(db).counts.conversation_adoptions, inspectDatabase(db).counts.adoption_choices], [1, 1]);
  db.prepare('UPDATE conversation_adoptions SET history_owners=?, workspace=?')
    .run(JSON.stringify({ 'pruned-task': 'previous-owner' }), '["/project"]');
  assert.equal(inspectDatabase(db).schema, 'adoption-choices');
  for (const [table, column, values] of [
    ['conversation_adoptions', 'history_owners', ['[]', 'null', '{"id":5}', '{']],
    ['conversation_adoptions', 'workspace', ['{}', 'null', '[42]', '[']],
    ['adoption_choices', 'workspace', ['', '{}', '["/project",false]']],
    ['adoption_choices', 'title_hash', ['invalid']],
  ]) for (const value of values) {
    db.exec('SAVEPOINT bad_record');
    db.prepare(`UPDATE ${table} SET ${column}=?`).run(value);
    assert.throws(() => inspectDatabase(db), new RegExp(table));
    db.exec('ROLLBACK TO bad_record; RELEASE bad_record');
  }
});

test('SQLite integrity and foreign-key checks detect readable databases with inconsistent contents', t => {
  const { db } = currentStore(t);
  db.exec(`CREATE TABLE helper (n INTEGER CHECK (n > 0));
    PRAGMA ignore_check_constraints=ON;
    INSERT INTO helper VALUES(-1);
    PRAGMA ignore_check_constraints=OFF`);
  assert.equal(db.prepare('SELECT count(*) AS n FROM helper').get().n, 1);
  assert.throws(() => inspectDatabase(db), /integrity_check.*helper/);
  db.exec(`DROP TABLE helper;
    PRAGMA foreign_keys=OFF;
    CREATE TABLE child (parent TEXT REFERENCES tasks(id));
    INSERT INTO child VALUES('missing');
    PRAGMA foreign_keys=ON`);
  assert.throws(() => inspectDatabase(db), /foreign_key_check.*child/);
});

test('doctor exits nonzero on wrong databases, missing columns and truncated backups; diagnosis is read-only', t => {
  const dir = temporary(t), root = join(dir, 'plugin'), data = join(dir, 'data');
  const repo = fileURLToPath(new URL('../', import.meta.url));
  for (const name of ['src', 'scripts', 'dist', 'rules', 'skills', 'sidecars', 'plugin.json', 'cordis.patch.yml', 'hooks.json',
    'mcp_config.json', 'package.json', 'package-lock.json', 'README.md', 'docs','integrations/gemini'])
    cpSync(join(repo, name), join(root, name), { recursive: true });
  writeDistManifest(root, buildInputHashes(root));
  mkdirSync(data);
  const path = join(data, 'tasks.sqlite');
  const env = { ...process.env, CODEX_RELAY_DATA: data, CODEX_RELAY_SOCKET_DIR: join(dir, 'socket'),
    CODEX_RELAY_CODEX: process.execPath, CODEX_RELAY_AGENTAPI: process.execPath, CODEX_RELAY_RETENTION_DAYS: '0' };
  const doctor = () => {
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'doctor.mjs')], { env, encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    return result;
  };
  const store = new Store(data);
  store.close();
  const ok = doctor();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /\[OK\] SQLite .*schema=adoption-choices/);
  // Reopen v0.1.2's actual three-table layout, before the actor migration and named indexes.
  rmSync(path);
  let db = new DatabaseSync(path);
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, origin TEXT NOT NULL, request_key TEXT NOT NULL,
      body TEXT NOT NULL, UNIQUE(origin,request_key));
    CREATE TABLE notices (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE discussion_messages (task_id TEXT NOT NULL, message_key TEXT NOT NULL, speaker TEXT NOT NULL,
      body TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(task_id,message_key));
    INSERT INTO tasks VALUES ('old','conversation','one','{"id":"old","origin":"conversation","requestKey":"one","events":[],"status":"done"}');
    INSERT INTO discussion_messages VALUES ('old','key','main','old event','2020-01-01')`);
  db.close();
  const legacy = doctor();
  assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
  assert.match(legacy.stdout, /\[OK\] SQLite .*discussion_messages=1.*tasks=1.*schema=legacy/);
  db = new DatabaseSync(path);
  db.exec('ALTER TABLE tasks DROP COLUMN body');
  db.close();
  const damaged = doctor();
  assert.equal(damaged.status, 1, damaged.stdout);
  assert.match(damaged.stdout, /\[FAIL\] SQLite .*缺少必需列 tasks.body/);
  rmSync(path);
  db = new DatabaseSync(path);
  db.exec('CREATE TABLE unrelated(v)');
  db.close();
  const wrong = doctor();
  assert.equal(wrong.status, 1, wrong.stdout);
  assert.match(wrong.stdout, /\[FAIL\] SQLite .*缺少必需表 tasks/);
  db = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name), ['unrelated']);
  db.close();
  truncateSync(path, 300);
  const truncated = doctor();
  assert.equal(truncated.status, 1, truncated.stdout);
  assert.match(truncated.stdout, /\[FAIL\] SQLite .*(malformed|corrupt|not a database)/i);
  writeFileSync(path, 'corrupt backup');
  const corrupt = doctor();
  assert.equal(corrupt.status, 1, corrupt.stdout);
  assert.match(corrupt.stdout, /\[FAIL\] SQLite .*not a database/i);
});
