import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registeredTree } from './worktrees.mjs';
import { lockDirectory } from './ipc.mjs';
import { globalLimit, hubRoot, sharedTrees } from './hub-path.mjs';

const sourceId = dir => createHash('sha256').update(dir).digest('hex');
const marker = id => 'live-' + id + '.sqlite';
function owned(path, kind) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid() || !stat[kind]()) throw Error('Relay 共享调度目录或文件所有权异常。');
  return stat;
}
function directory(path, create) {
  if (create) mkdirSync(path, { recursive:true, mode:0o700 });
  if (owned(path, 'isDirectory').mode & 0o077) throw Error('Relay 共享目录必须仅限当前用户访问。');
}
function connect(root, readOnly = false) {
  directory(root, !readOnly);
  const file = join(root, 'hub.sqlite');
  if (lstatSync(file, { throwIfNoEntry:false })) owned(file, 'isFile');
  const db = new DatabaseSync(file, { readOnly });
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF');
  return db;
}

// A process holds an exclusive, non-WAL SQLite lock for its entire lifetime.
// Wall clocks, PID reuse, suspended workers and idle model streams cannot
// expire a live seat. A killed worker automatically loses the OS lock.
function live(root, id) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw Error('调度来源 ID 异常。');
  const file = join(root, marker(id));
  if (!existsSync(file)) return false;
  owned(file, 'isFile');
  const probe = new DatabaseSync(file, { readOnly:true });
  try {
    probe.exec('PRAGMA busy_timeout=0; PRAGMA schema_version');
    return false;
  } catch (err) {
    if ([5, 6].includes(err.errcode & 255)) return true;
    throw err;
  } finally { probe.close(); }
}

const stats = (db, root, self) => {
  let running = 0, waitingWorkers = 0;
  for (const row of db.prepare('SELECT source,active,count(*) n FROM seats GROUP BY source,active').all()) {
    if (row.source !== self && !live(root, row.source)) continue;
    if (row.active) running += row.n;
    else waitingWorkers++;
  }
  return { globalLimit, running, waitingWorkers };
};

// Per-origin task ledgers stay authoritative for execution, results and
// recovery. Only admission tickets and a local index of ledger paths are shared.
export class Hub {
  #db;
  #lock;
  #id;
  #root;
  #waiting = null;
  #retired = new Set();
  #retry;
  constructor(dataDir, role) {
    const path = realpathSync.native(dataDir);
    this.#id = sourceId(path);
    this.#root = hubRoot();
    this.worktreesDir = sharedTrees();
    const db = this.#db = connect(this.#root);
    try {
      directory(this.worktreesDir, true);
      const file = marker(this.#id);
      if (lstatSync(join(this.#root, file), { throwIfNoEntry:false })) owned(join(this.#root, file), 'isFile');
      this.#lock = lockDirectory(this.#root, file);
      if (!this.#lock) throw Error('同一任务库已有调度进程。');
      // A simultaneous first open may fail the journal-mode lock upgrade
      // immediately even with busy_timeout. Retry only before serving requests.
      for (let attempt = 0; ; attempt++) {
        try { db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL'); break; }
        catch (error) {
          if ((error.errcode & 255) !== 5 || attempt >= 8) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** attempt);
        }
      }
      this.#transaction(() => {
        db.exec('CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY,path TEXT NOT NULL,role TEXT NOT NULL);' +
          'CREATE TABLE IF NOT EXISTS seats (seq INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL,' +
          'task TEXT NOT NULL, active INTEGER NOT NULL, touched INTEGER NOT NULL, UNIQUE(source,task));' +
          'CREATE UNIQUE INDEX IF NOT EXISTS first_waiter ON seats(source) WHERE active=0');
        db.prepare('INSERT OR REPLACE INTO sources VALUES(?,?,?)').run(this.#id, path, role);
        db.prepare('DELETE FROM seats WHERE source=?').run(this.#id);
        this.#reap();
      });
    } catch (error) { this.#lock?.close(); db.close(); throw error; }
  }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #reap() {
    const db = this.#db;
    for (const { source } of db.prepare('SELECT DISTINCT source FROM seats WHERE source<>?').all(this.#id)) {
      if (!live(this.#root, source)) db.prepare('DELETE FROM seats WHERE source=?').run(source);
    }
    // Only queue positions have a heartbeat. A paused client must not
    // indefinitely strand capacity at the front of the line.
    db.prepare('DELETE FROM seats WHERE active=0 AND touched<?').run(Date.now() - 5000);
  }

  take(task) {
    const db = this.#db, id = this.#id;
    if (this.#retired.has(task)) {
      this.#flush();
      if (this.#retired.has(task)) return false;
    }
    const granted = this.#transaction(() => {
      if (this.#waiting !== task) db.prepare('DELETE FROM seats WHERE source=? AND active=0').run(id);
      const now = Date.now();
      const { seq, active } = db.prepare('INSERT INTO seats(source,task,active,touched) VALUES(?,?,0,?) ' +
        'ON CONFLICT(source,task) DO UPDATE SET touched=excluded.touched RETURNING seq,active').get(id, task, now);
      if (active) throw Error('任务已占用调度名额。');
      const ahead = db.prepare('SELECT count(*) n FROM seats WHERE active=1 OR seq<?');
      if (ahead.get(seq).n >= globalLimit) {
        this.#reap();
        if (ahead.get(seq).n >= globalLimit) return false;
      }
      db.prepare('UPDATE seats SET active=1 WHERE seq=?').run(seq);
      return true;
    });
    this.#waiting = granted ? null : task;
    return granted;
  }

  get waiting() { return this.#waiting; }

  withdraw() {
    if (this.#waiting) this.release(this.#waiting);
  }

  release(task) {
    if (this.#waiting === task) this.#waiting = null;
    this.#retired.add(task);
    this.#flush();
  }

  #flush() {
    try {
      const drop = this.#db.prepare('DELETE FROM seats WHERE source=? AND task=?');
      for (const task of this.#retired) {
        drop.run(this.#id, task);
        this.#retired.delete(task);
      }
    } catch (error) {
      if (!this.#retry) {
        console.error('[codex-relay] 暂时无法归还调度名额，将重试', error.message);
        this.#retry = setTimeout(() => { this.#retry = null; this.#flush(); }, 500).unref();
      }
    }
  }

  summary() { return stats(this.#db, this.#root, this.#id); }

  close() {
    clearTimeout(this.#retry);
    try { this.#db.prepare('DELETE FROM seats WHERE source=?').run(this.#id); }
    finally { this.#lock.close(); this.#db.close(); }
  }
}


// OS-user console only. Never register this cross-origin view as an MCP tool.
// Query the ledgers on demand instead of replicating every live preview.
const fields = ['title','status','cwd','host','kind','mode','model','created','updated','channel','entry',
  'repoRoot','worktreePath','worktreeArchive','worktreeCleanedAt','worktreeCleanupError','worktreeBranch','mergeStatus'];
function ledgerRows(source, { trees, all, repo, check }) {
  const path = source.path;
  if (!isAbsolute(path) || sourceId(path) !== source.id || realpathSync.native(path) !== path) throw Error('任务库位置已变更。');
  owned(path, 'isDirectory');
  const file = join(path, 'tasks.sqlite');
  owned(file, 'isFile');
  const db = new DatabaseSync(file, { readOnly:true });
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF');
    const columns = fields.map(k => "json_extract(body,'$." + k + "') AS " + k);
    const filters = [];
    if (trees) filters.push("json_extract(body,'$.worktree') = 1");
    if (!all && !trees) filters.push("json_extract(body,'$.status') NOT IN ('done','cancelled')");
    if (!all && trees) filters.push("(json_extract(body,'$.worktreeCleanedAt') IS NULL OR json_extract(body,'$.worktreeArchive') IS NOT NULL)");
    if (repo) filters.push("json_extract(body,'$.repoRoot')=?");
    return db.prepare('SELECT id,' + columns.join(',') + ' FROM tasks' +
      (filters.length ? ' WHERE ' + filters.join(' AND ') : '')).all(...(repo ? [repo] : [])).map(row => {
      const item = { source:source.role, ...Object.fromEntries(Object.entries(row).filter(([,v]) => v != null)) };
      if (trees) {
        item.location = item.worktreeArchive || (!item.worktreeCleanedAt && item.worktreePath) || null;
        item.state = item.worktreeCleanupError ? 'cleanup-error' : item.worktreeArchive ? 'archived' :
          item.worktreeCleanedAt ? 'cleaned' : !item.worktreePath ? 'planned' : 'active';
        if (check && item.location) {
          item.present = existsSync(join(item.location, '.git'));
          item.registered = item.present && registeredTree(item.repoRoot,item.location,item.worktreeArchive ? null : item.worktreeBranch);
        }
      }
      return item;
    });
  } finally { db.close(); }
}

export function overview(options = {}) {
  const root = hubRoot();
  const result = { globalLimit, running:0, waitingWorkers:0, sources:[], tasks:[], worktreesDir:sharedTrees() };
  if (!existsSync(join(root, 'hub.sqlite'))) return result;
  const db = connect(root, true);
  try {
    Object.assign(result, stats(db, root));
    for (const source of db.prepare('SELECT * FROM sources ORDER BY role,id').all()) {
      const info = { role:source.role, online:live(root,source.id) };
      try {
        const rows = ledgerRows(source, options);
        result.tasks.push(...rows);
        info.count = rows.length;
      } catch (error) { info.error = error.message; }
      result.sources.push(info);
    }
    if (options.trees && options.check && !options.repo) {
      const tracked = new Set(result.tasks.map(t => t.id));
      const root = result.worktreesDir;
      result.untracked = [];
      for (const base of [root,join(root,'.accepted')]) {
        if (!existsSync(base)) continue;
        directory(base,false);
        for (const item of readdirSync(base,{withFileTypes:true})) {
          if (item.name === '.accepted' || !item.isDirectory() || tracked.has(item.name)) continue;
          result.untracked.push(join(base,item.name));
        }
      }
    }
    result.tasks.sort((a,b) => (b.updated || '').localeCompare(a.updated || '') || a.id.localeCompare(b.id));
    return result;
  } finally { db.close(); }
}
