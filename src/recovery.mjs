import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, createReadStream, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import * as sqlite from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { inspectDatabase } from './database-diagnostics.mjs';
import { dataLockName, inside, socketDir as defaultSocketDir } from './paths.mjs';
import { active } from './store.mjs';
import { iterateRows } from './store-schema.mjs';
import { version } from './version.mjs';
import { captureWorktrees, restoreWorktrees } from './worktree-recovery.mjs';
import { checkTargetHistory } from './recovery-history.mjs';

const format = 'codex-relay-backup/1';
const manifestName = 'backup.json';
const dbName = 'tasks.sqlite';
const optionalStat = path => lstatSync(path, { throwIfNoEntry: false });

function directory(path) {
  if (!lstatSync(path).isDirectory()) throw Error('Expected a directory: ' + path);
  return realpathSync(path);
}

function newDestination(path) {
  const target = resolve(path);
  if (optionalStat(target)) throw Error('Destination already exists; choose a new directory: ' + target);
  return join(realpathSync(dirname(target)), basename(target));
}

function separate(source, target) {
  if (inside(source, target)) throw Error('Destination must be outside ' + source);
}

function removeStage(stage) {
  // Recovered checkout directories can have read-only permissions. On some
  // platforms recursive rm reports ENOTEMPTY for an undeletable child.
  try { rmSync(stage, { recursive: true, force: true }); }
  catch (error) {
    if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    function unlock(path) {
      if (!lstatSync(path).isDirectory()) return;
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) unlock(join(path, name));
    }
    unlock(stage);
    rmSync(stage, { recursive: true });
  }
}

// Reserve the final name exclusively. A worker racing us on a fresh data path either
// wins mkdir or makes the reservation nonempty; rename cannot replace its database.
function publish(stage, target) {
  mkdirSync(target, { mode: 0o700 });
  const reservation = lstatSync(target);
  try {
    renameSync(stage, target);
  } catch (error) {
    const current = optionalStat(target);
    if (current?.ino === reservation.ino && current.dev === reservation.dev) {
      try { rmdirSync(target); } catch { /* Another process used the reservation. */ }
    }
    throw error;
  }
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// All archive payloads are plain files. Symlinks in a task checkout are encoded by
// the worktree archive. Hash paths as well as bytes, including empty directories.
async function payloadDigest(root, worktrees, copyTo) {
  const hash = createHash('sha256');
  hash.update('worktree-records\0' + JSON.stringify(worktrees) + '\0');
  async function visit(rel) {
    const path = join(root, rel);
    const info = lstatSync(path);
    const output = copyTo && join(copyTo, rel);
    if (info.isDirectory()) {
      if (output) mkdirSync(output, { mode: 0o700 });
      hash.update('directory\0' + rel + '\0');
      for (const name of readdirSync(path).sort()) await visit(join(rel, name));
    } else if (info.isFile()) {
      if (output) copyFileSync(path, output, constants.COPYFILE_EXCL);
      hash.update('file\0' + rel + '\0' + await hashFile(output || path) + '\0');
    } else {
      throw Error('Unexpected archive file type: ' + rel);
    }
  }
  const names = readdirSync(root).sort();
  if (names.some(name => ![dbName, manifestName, 'worktrees'].includes(name))) throw Error('Unexpected file in backup');
  for (const name of [dbName, 'worktrees']) await visit(name);
  return hash.digest('hex');
}

function inspectSnapshot(db) {
  db.exec('PRAGMA trusted_schema=OFF; BEGIN');
  try {
    const schema = inspectDatabase(db);
    const tasks = Array.from(iterateRows(db, 'SELECT body FROM tasks ORDER BY id'), row => JSON.parse(row.body));
    return { schema, tasks };
  } finally { db.exec('ROLLBACK'); }
}

function compareRelatedRecords(db, original, counts) {
  db.prepare('ATTACH DATABASE ? AS original').run(original);
  for (const [table, count] of Object.entries(counts)) {
    if (table === 'tasks' || !count) continue;
    // Table names come from inspectDatabase. Row IDs are delivery and pagination cursors.
    const columns = ['notices', 'discussion_messages'].includes(table) ? 'rowid, *' : '*';
    const changed = db.prepare(`SELECT 1 FROM (SELECT ${columns} FROM main.${table}
      EXCEPT SELECT ${columns} FROM original.${table}) LIMIT 1`).get();
    if (changed) throw Error('Restore changed associated records in ' + table);
  }
}

function inventory(tasks) {
  return tasks.map(t => ({
    id: t.id, origin: t.origin, delegateOrigin: t.delegateOrigin ?? null, status: t.status,
    threadId: t.threadId ?? null, target: t.host || 'local', cwd: t.cwd ?? null,
    worktreePath: t.worktreePath ?? null, lease: !!t.lease,
  }));
}

export async function backupRelay({ dataDir, out }) {
  const source = directory(resolve(dataDir));
  const target = newDestination(out);
  separate(source, target);
  const database = join(source, dbName);
  if (!lstatSync(database).isFile()) throw Error('Expected a regular Relay database: ' + database);
  for (const suffix of ['-shm', '-wal', '-journal']) {
    const sidecar = optionalStat(database + suffix);
    if (sidecar && !sidecar.isFile()) throw Error('Unexpected SQLite sidecar: ' + database + suffix);
  }
  const stage = mkdtempSync(join(dirname(target), '.relay-backup-'));
  const snapshot = join(stage, dbName);
  let live;
  try {
    live = new sqlite.DatabaseSync(database, { readOnly: true });
    live.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF');
    const dataVersion = () => live.prepare('PRAGMA data_version').get().data_version;
    const before = dataVersion();
    // Node 22.13 predates sqlite.backup(). VACUUM INTO also takes a SQLite-managed
    // snapshot of committed pages (including WAL) on that supported runtime.
    if (typeof sqlite.backup === 'function') await sqlite.backup(live, snapshot);
    else live.prepare('VACUUM INTO ?').run(snapshot);
    const db = new sqlite.DatabaseSync(snapshot);
    let schema, tasks;
    try {
      db.exec('PRAGMA journal_mode=DELETE');
      ({ schema, tasks } = inspectSnapshot(db));
    } finally { db.close(); }
    const archives = join(stage, 'worktrees');
    mkdirSync(archives, { mode: 0o700 });
    const worktrees = captureWorktrees(tasks, source, archives);
    if (worktrees.length && before !== dataVersion())
      throw Error('Relay records changed while capturing worktrees. Retry with the task writers idle.');
    const records = inventory(tasks);
    const manifest = {
      format, createdAt: new Date().toISOString(), relayVersion: version,
      source: { dataDir: source, hostname: hostname(), platform: process.platform },
      database: schema, activeTaskIds: tasks.filter(t => active.has(t.status)).map(t => t.id),
      tasks: records, worktrees, payloadSha256: await payloadDigest(stage, worktrees),
      historyDependency: 'Each threadId requires its Codex history on the recorded execution target. Use restore --check-history TARGET to query that Codex installation.',
    };
    writeFileSync(join(stage, manifestName), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    publish(stage, target);
    return { archive: target, ...manifest };
  } finally {
    live?.close();
    removeStage(stage);
  }
}

async function socketListening(path) {
  if (!optionalStat(path)) return false;
  if (!lstatSync(path).isSocket()) throw Error('Unexpected worker socket file: ' + path);
  return new Promise((accept, reject) => {
    const socket = net.createConnection(path);
    socket.once('connect', () => { socket.destroy(); accept(true); });
    socket.once('error', error => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) accept(false);
      else reject(error);
    });
    socket.setTimeout(1000, () => socket.destroy(Error('Worker socket probe timed out: ' + path)));
  });
}

// Hold a reader on an existing lock DB until publication. Both old socket-only
// workers and current dual-lock workers take an EXCLUSIVE transaction at startup.
function lockReader(path) {
  if (!lstatSync(path).isFile()) throw Error('Unexpected worker lock file: ' + path);
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN');
    db.prepare('PRAGMA schema_version').get();
    return db;
  } catch (error) {
    db.close();
    throw Error('Worker lock is busy or unreadable: ' + path, { cause: error });
  }
}

async function checkEnvironment(socketDir, target, locks) {
  if (optionalStat(socketDir)) {
    directory(socketDir);
    const workerLock = join(socketDir, 'worker.lock.sqlite');
    if (optionalStat(workerLock)) locks.push(lockReader(workerLock));
    if (await socketListening(join(socketDir, 'events.sock')))
      throw Error('A worker is listening in ' + socketDir + '. Stop it or select the isolated destination runtime.');
  }
  if (optionalStat(target)?.isDirectory()) {
    const dataLock = join(target, dataLockName);
    if (optionalStat(dataLock)) locks.push(lockReader(dataLock));
  }
}

export async function restoreRelay({ from, to, dryRun = false, socketDir = defaultSocketDir, checkHistory = [] }) {
  const archive = directory(resolve(from));
  const manifestFile = join(archive, manifestName);
  if (!lstatSync(manifestFile).isFile()) throw Error('Expected regular ' + manifestName);
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  if (manifest.format !== format) throw Error('Unsupported backup format: ' + manifest.format);
  const locks = [];
  let stage;
  try {
    const runtime = resolve(socketDir);
    await checkEnvironment(runtime, resolve(to), locks);
    const target = newDestination(to);
    separate(archive, target);
    if (target !== manifest.source.dataDir) separate(manifest.source.dataDir, target);
    if (inside(target, runtime) || inside(runtime, target)) throw Error('Keep restored data and runtime socket directories separate.');
    stage = mkdtempSync(join(dirname(target), '.relay-restore-'));
    const input = join(stage, 'input'), data = join(stage, 'data');
    mkdirSync(input, { mode: 0o700 });
    mkdirSync(data, { mode: 0o700 });
    if (await payloadDigest(archive, manifest.worktrees, input) !== manifest.payloadSha256)
      throw Error('Backup payload SHA-256 mismatch. Check the database and worktree archive for damage.');
    const database = join(data, dbName);
    const original = join(input, dbName);
    copyFileSync(original, database, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const db = new sqlite.DatabaseSync(database);
    let schema, tasks, fields;
    try {
      ({ schema, tasks } = inspectSnapshot(db));
      // v0.4.1 backed up task_outputs in the SQLite payload but omitted it
      // from the count inventory. Accept that exact legacy representation.
      const recorded = manifest.database;
      const comparable = structuredClone(schema);
      if (recorded?.counts && !Object.hasOwn(recorded.counts,'task_outputs') &&
          !Object.hasOwn(schema.counts,'task_file_pages')) delete comparable.counts.task_outputs;
      if (!isDeepStrictEqual(comparable, recorded) ||
          !isDeepStrictEqual(inventory(tasks), manifest.tasks) ||
          !isDeepStrictEqual(tasks.filter(t => active.has(t.status)).map(t => t.id), manifest.activeTaskIds))
        throw Error('Backup manifest differs from the database snapshot');
      fields = restoreWorktrees(tasks, manifest.worktrees, join(input, 'worktrees'), data, target);
      db.exec('BEGIN IMMEDIATE');
      const update = db.prepare('UPDATE tasks SET body=? WHERE id=?');
      for (const t of tasks) {
        const overrides = fields.get(t.id);
        if (overrides || t.pid != null || t.birth != null) {
          // PID and birth identify processes in the source environment. Status/lease,
          // turn IDs and retry state stay intact for normal Supervisor recovery.
          Object.assign(t, overrides);
          if (t.pid != null) t.pid = null;
          if (t.birth != null) t.birth = null;
          update.run(JSON.stringify(t), t.id);
        }
      }
      db.exec('COMMIT');
      const verified = inspectSnapshot(db);
      if (!isDeepStrictEqual(verified.schema, schema) || !isDeepStrictEqual(verified.tasks, tasks))
        throw Error('Restored database verification failed');
      compareRelatedRecords(db, original, schema.counts);
    } finally { db.close(); }
    const history = await checkTargetHistory(tasks, checkHistory);
    const worktrees = tasks.filter(t => fields.has(t.id)).map(t => ({
      id:t.id, state:t.recoveryWorktree.state, path:t.worktreeArchive || t.worktreePath, recovery:t.recoveryWorktree,
    }));
    if (!dryRun) {
      // Recheck an initially absent lock/socket immediately before handing over the data.
      await checkEnvironment(runtime, target, locks);
      publish(data, target);
    }
    return { mode: dryRun ? 'dry-run' : 'restored', target, database: schema, activeTaskIds: manifest.activeTaskIds,
      source: manifest.source, worktrees, history, historyDependency: manifest.historyDependency };
  } finally {
    for (const db of locks) db.close();
    if (stage) removeStage(stage);
  }
}
