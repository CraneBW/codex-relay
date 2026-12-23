import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { fingerprint } from './dist-status.mjs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { unlinkIfPresent } from '../src/file-cleanup.mjs';
import { convertFilePages } from '../src/file-pages.mjs';

export const receiptName = '.codex-relay-installed.json';
export const metadataName = '.codex-relay-release.json';
export const stat = path => lstatSync(path, { throwIfNoEntry:false });
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const readText = path => stat(path) ? readFileSync(path, 'utf8') : null;

export function atomicWrite(path, value, mode = 0o600) {
  const tmp = join(dirname(path), '.codex-relay-' + randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, value, { mode, flag:'wx' });
    renameSync(tmp, path);
  } finally { unlinkIfPresent(tmp); }
}

function fileIdentity(path) {
  const info = lstatSync(path, { throwIfNoEntry:false, bigint:true });
  return info ? info.dev + '/' + info.ino : null;
}

function lock(path, message) {
  mkdirSync(dirname(path), { recursive:true, mode:0o700 });
  const existing = stat(path);
  if (existing && !existing.isFile()) throw Error('后台锁路径类型异常 ' + path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    return db;
  } catch (error) {
    db.close();
    if ([5, 6].includes(error.errcode & 0xff)) throw Error(message + ' · ' + path);
    throw error;
  }
}

export async function runtimePaths(customConfig) {
  const explicitData = process.env.CODEX_RELAY_DATA || process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const explicitSocket = process.env.CODEX_RELAY_SOCKET_DIR;
  if (customConfig) return {
    data:explicitData ? [resolve(explicitData)] : [], socket:explicitSocket ? resolve(explicitSocket) : null,
  };
  const { dataDir, socketDir } = await import('../src/paths.mjs');
  const hostData = join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'codex-relay', 'events', 'data');
  return { data:[...new Set(explicitData ? [resolve(dataDir)] : [hostData, resolve(dataDir)])], socket:resolve(socketDir) };
}

export async function workerInfo(socketDir) {
  if (!socketDir) return { connected:false };
  return new Promise((done, fail) => {
    const socket = net.createConnection(join(socketDir, 'events.sock'));
    let connected = false, input = '';
    function finish(info) { socket.destroy(); done({ connected, info }); }
    socket.setEncoding('utf8');
    socket.setTimeout(1000, () => finish());
    socket.once('connect', () => {
      connected = true;
      socket.write(JSON.stringify({ method:'releaseInfo' }) + '\n');
    });
    socket.once('error', error => {
      if (!connected && !['ENOENT', 'ECONNREFUSED'].includes(error.code)) { socket.destroy(); fail(error); }
      else finish();
    });
    socket.once('end', () => finish());
    socket.on('data', part => {
      input += part;
      if (input.length > 16384) return finish();
      const newline = input.indexOf('\n');
      if (newline >= 0) {
        try { finish(JSON.parse(input.slice(0, newline)).result); }
        catch { finish(); }
      }
    });
  });
}

function isLegacyNodeProcess(pid, entry) {
  if (process.platform === 'linux') {
    const proc = '/proc/' + pid;
    try {
      // Node 24 names its main thread MainThread. Linux comm is a thread
      // label; the kernel exposes the executable and precise argv separately.
      const executable = readlinkSync(proc + '/exe').replace(/ \(deleted\)$/, '');
      const argv = readFileSync(proc + '/cmdline', 'utf8').split('\0');
      return basename(executable) === 'node' && argv.length === 3 && argv[1] === entry && argv[2] === '';
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
      throw Error('无法核对此安装的旧版 MCP 进程（PID ' + pid + '）· ' + error.message);
    }
  }
  // ps flattens argv on macOS. Confirm the executable independently so an
  // editor or shell displaying this command cannot be mistaken for Relay.
  const command = spawnSync('/bin/ps', ['-ww', '-p', pid, '-o', 'comm='], { encoding:'utf8' });
  return command.status === 0 && basename(command.stdout.trim()) === 'node';
}

// Legacy MCPs lazily resolve board.html through the mutable plugin path and
// never negotiate a build ID. Their published launcher execs node with exactly
// one absolute script argument. Use only processes owned by this user.
export function assertLegacyMcpStopped(destination) {
  const root = realpathSync.native(destination);
  const list = spawnSync('/bin/ps', ['-ww', '-U', String(process.getuid()), '-o', 'pid=', '-o', 'args='],
    { encoding:'utf8', maxBuffer:16 * 1024 * 1024 });
  if (list.status !== 0) throw Error('无法检查旧版 MCP 会话，请核对 /bin/ps 和当前用户的进程读取权限。');
  for (const line of list.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(?:node|\/.*?\/node) +(\/.*)\/dist\/server\.cjs$/.exec(line);
    if (!match) continue;
    let instance;
    try { instance = realpathSync.native(match[2]); } catch { continue; }
    if (instance !== root) continue;
    if (isLegacyNodeProcess(match[1], match[2] + '/dist/server.cjs'))
      throw Error('此安装的旧版 MCP 仍在运行（PID ' + match[1] + '）。请退出对应的 Antigravity 会话，再重试安装。');
  }
}

export async function withWorkerStopped(runtime, run) {
  const locks = [];
  const busy = '后台组件正在运行。请先排空任务并停止此入口的 worker，再重新运行安装命令';
  try {
    if (runtime.socket) {
      mkdirSync(runtime.socket, { recursive:true, mode:0o700 });
      const directory = stat(runtime.socket);
      if (!directory.isDirectory() || directory.uid !== process.getuid()) throw Error('套接字目录的所有者不匹配 ' + runtime.socket);
      locks.push(lock(join(runtime.socket, 'worker.lock.sqlite'), busy));
    }
    for (const data of runtime.data) locks.push(lock(join(data, 'data.lock.sqlite'), busy));
    if ((await workerInfo(runtime.socket)).connected) throw Error(busy);
    return run();
  } finally { for (const db of locks.reverse()) db.close(); }
}

function snapshotData(directories, backup) {
  const databases = [];
  for (const dir of directories) {
    const source = join(dir, 'tasks.sqlite');
    if (!existsSync(source)) continue;
    const name = databases.length === 0 ? 'tasks.sqlite' : 'tasks-' + (databases.length + 1) + '.sqlite';
    const snapshot = join(backup, name);
    const db = new DatabaseSync(source, { readOnly:true });
    try { db.prepare('VACUUM INTO ?').run(snapshot); } finally { db.close(); }
    chmodSync(snapshot, 0o600);
    const check = new DatabaseSync(snapshot, { readOnly:true });
    try {
      const rows = check.prepare('PRAGMA integrity_check').all();
      if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw Error('任务索引备份未通过完整性检查 ' + snapshot);
    } finally { check.close(); }
    databases.push({ source, file:name, sha256:fingerprint(snapshot) });
  }
  return databases;
}

// The file-page schema is private to the newer reader. Only expand under
// the installer locks, after a verified database snapshot and before switching
// to a generation without a reader. A failed switch leaves data readable
// by the current generation, which supports both representations.
function prepareEarlierReader(databases) {
  for (const { source } of databases) {
    const db = new DatabaseSync(source);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tasks' AND type='table'").get()) continue;
      if (db.prepare("SELECT 1 FROM tasks WHERE json_type(body,'$.reconciliation')='object' LIMIT 1").get())
        throw Error('仍有待核对的写入，请先在当前版本核对原轮次再回滚。');
      const paged = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_file_pages' AND type='table'").get();
      if (!paged && !db.prepare("SELECT 1 FROM tasks WHERE json_type(body,'$.filesKey') IS NOT NULL LIMIT 1").get()) continue;
      const { files } = convertFilePages(db, true);
      console.log('已为旧版还原变更清单 ' + files + ' 条。');
    } finally { db.close(); }
  }
}

export class InstallTransaction {
  constructor(config) {
    this.configFile = join(config, 'config.json');
    const plugins = join(config, 'plugins');
    this.destination = join(plugins, 'codex-relay');
    this.state = join(plugins, '.codex-relay-install');
    this.work = join(this.state, 'pending');
    this.stage = join(this.work, 'stage');
    this.history = join(this.state, 'backups');
    this.generations = join(this.state, 'generations');
    this.pointer = join(this.state, 'last-install');
    this.journal = join(this.work, 'journal.json');
    this.lock = lock(join(this.state, 'install.lock.sqlite'), '另一个安装进程正在工作，请稍后重试');
  }

  backup(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('安装记录编号无效');
    return join(this.history, id);
  }

  lastBackup() {
    const id = readText(this.pointer);
    const path = id && this.backup(id);
    if (!path || !stat(join(path, 'plugin'))) throw Error('没有可回滚的旧插件备份。');
    return path;
  }

  activeGeneration() {
    const info = stat(this.destination);
    if (!info || info.isDirectory()) return null;
    if (info.isSymbolicLink()) {
      const value = readlinkSync(this.destination);
      if (/^\.codex-relay-install\/generations\/[a-f0-9-]{36}$/.test(value)) {
        const path = join(dirname(this.destination), value);
        if (stat(path)?.isDirectory()) return path;
      }
    }
    throw Error('检测到本地修改，请先保存 ' + this.destination);
  }

  pointTo(generation, name) {
    const link = join(this.work, name);
    unlinkIfPresent(link);
    symlinkSync(relative(dirname(this.destination), generation), link);
    renameSync(link, this.destination);
  }

  requiresRecovery() {
    const text = readText(this.journal);
    return text !== null && JSON.parse(text).id !== readText(this.pointer);
  }

  recover() {
    const text = readText(this.journal);
    if (text !== null) {
      const { id, hadPlugin, previousId, legacyTarget, settings } = JSON.parse(text);
      if (previousId && !/^[a-f0-9-]{36}$/.test(previousId)) throw Error('旧版安装记录编号无效');
      const previousGeneration = previousId && join(this.generations, previousId);
      if (readText(this.pointer) !== id) {
        const backup = this.backup(id), old = join(backup, 'plugin');
        const generation = join(this.generations, id);
        const releaseActivePath = () => {
          const active = stat(this.destination);
          if (active?.isDirectory()) {
            mkdirSync(this.generations, { recursive:true, mode:0o700 });
            renameSync(this.destination, generation);
          } else if (active) unlinkSync(this.destination);
        };
        if (previousGeneration) {
          if (legacyTarget && stat(join(this.work, 'replaced-pointer'))) {
            if (stat(this.destination)?.isDirectory()) releaseActivePath();
            if (!stat(this.destination)) this.pointTo(previousGeneration, 'revert');
          } else if (this.activeGeneration() === generation) this.pointTo(previousGeneration, 'revert');
        } else if (stat(old)) {
          // A legacy directory is moved only while both worker locks are held.
          releaseActivePath();
          renameSync(old, this.destination);
        } else if (!hadPlugin && (this.activeGeneration() === generation || (legacyTarget && !stat(this.stage)))) {
          releaseActivePath();
        }
        const configInode = readText(join(this.work, 'config-inode'));
        if (settings && configInode && fileIdentity(this.configFile) === configInode && readText(this.configFile) === settings.next) {
          if (settings.original === null) unlinkSync(this.configFile);
          else atomicWrite(this.configFile, settings.original, settings.mode);
        }
        // A process may have resolved this physical generation just before a crash.
        // Preserve its lazy imports, any later user files and its pre-switch DB snapshot.
        if (stat(generation)) {
          console.log('恢复时保留的插件目录 ' + generation);
          if (stat(backup)) console.log('恢复时保留的升级前备份 ' + backup);
        } else rmSync(backup, { recursive:true, force:true });
      }
    }
    rmSync(this.work, { recursive:true, force:true });
  }

  begin() { mkdirSync(this.stage, { recursive:true, mode:0o700 }); }

  switch(build, settings, runtime, identity, verifyLocal) {
    const hadPlugin = Boolean(stat(this.destination)), id = randomUUID(), backup = this.backup(id);
    const originalConfig = readText(this.configFile);
    const previousGeneration = this.activeGeneration();
    const legacyTarget = !identity.buildId;
    const previousId = previousGeneration && basename(previousGeneration);
    atomicWrite(this.journal, JSON.stringify({ id, hadPlugin, previousId, legacyTarget, settings }));
    if (!legacyTarget) {
      const previous = hadPlugin ? { version:build.version, buildId:build.buildId, commit:build.commit,
        backup:relative(dirname(this.destination), backup) } : null;
      writeFileSync(join(this.stage, metadataName), JSON.stringify({ ...identity, migrationVersion:1, previous }, null, 2) + '\n', { mode:0o600 });
    }
    if (hadPlugin) {
      mkdirSync(backup, { recursive:true, mode:0o700 });
      const databases = snapshotData(runtime.data, backup);
      if (originalConfig !== null) writeFileSync(join(backup, 'config.json'), originalConfig, { mode:0o600 });
      writeFileSync(join(backup, 'backup.json'), JSON.stringify({ ...build, databases }, null, 2), { mode:0o600 });
      if (!stat(join(this.stage,'src/file-pages.mjs'))) prepareEarlierReader(databases);
    }
    if (previousGeneration) symlinkSync(relative(backup, previousGeneration), join(backup, 'plugin'));
    else if (hadPlugin) renameSync(this.destination, join(backup, 'plugin'));
    if (legacyTarget) {
      if (previousGeneration) renameSync(this.destination, join(this.work, 'replaced-pointer'));
      renameSync(this.stage, this.destination);
    } else {
      mkdirSync(this.generations, { recursive:true, mode:0o700 });
      const generation = join(this.generations, id);
      renameSync(this.stage, generation);
      this.pointTo(generation, 'candidate');
    }
    if (hadPlugin) verifyLocal(join(backup, 'plugin'));
    applySettings(this.configFile, settings, inode => atomicWrite(join(this.work, 'config-inode'), inode));
    atomicWrite(this.pointer, id);
    if (hadPlugin) console.log('升级前备份 ' + backup);
    if (build.rollbackUnavailable) console.log('旧版备份仅供手动恢复 · ' + build.rollbackUnavailable);
  }
}

export function applySettings(path, settings, recordInode) {
  if (!settings) return;
  const { original, next, mode } = settings;
  const tmp = join(dirname(path), '.codex-relay-' + randomUUID() + '.tmp');
  const check = () => {
    if (readText(path) !== original) throw Error('反重力刚更新了配置，请重新运行安装命令以合并最新设置。');
  };
  try {
    writeFileSync(tmp, next, { mode, flag:'wx' });
    check();
    if (original !== null) {
      const backup = join(dirname(path), 'config.before-codex-relay-' + randomUUID() + '.json');
      writeFileSync(backup, original, { mode:0o600, flag:'wx' });
      console.log('配置备份 ' + backup);
    }
    check();
    recordInode?.(fileIdentity(tmp));
    renameSync(tmp, path);
  } finally { unlinkIfPresent(tmp); }
}

// Record user files and directories while copying them. Re-read the old tree after
// switching the pointer to catch an edit that raced staging, including a new unknown file.
export function unknownFiles(source, managed, stage) {
  const directories = new Set();
  for (const file of managed) {
    for (let parent = dirname(file); parent !== '.'; parent = dirname(parent)) directories.add(parent);
  }
  const snapshot = Object.create(null);
  function visit(name) {
    if (managed.has(name) || name === receiptName || name === metadataName) return;
    const path = join(source, name), dest = stage && join(stage, name);
    const info = stat(path);
    if (!name || info.isDirectory()) {
      const userDirectory = name && !directories.has(name);
      if (userDirectory && dest) mkdirSync(dest, { recursive:true });
      for (const child of readdirSync(path).sort()) visit(join(name, child));
      if (userDirectory) {
        snapshot[name] = ['directory', info.mode & 0o7777];
        if (dest) chmodSync(dest, info.mode & 0o7777);
      }
    } else {
      if (info.isFile()) snapshot[name] = ['file', info.mode & 0o7777, fingerprint(path)];
      else if (info.isSymbolicLink()) snapshot[name] = ['link', readlinkSync(path)];
      else throw Error('插件目录中有无法安全复制的本地文件 ' + path);
      if (dest) {
        mkdirSync(dirname(dest), { recursive:true });
        cpSync(path, dest, { errorOnExist:true, force:false, preserveTimestamps:true, verbatimSymlinks:true });
      }
    }
  }
  visit('');
  return JSON.stringify(snapshot);
}
