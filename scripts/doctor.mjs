import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dataDir, dataLockName, socketDir, socketPath } from '../src/paths.mjs';
import { inspectDatabase } from '../src/database-diagnostics.mjs';
import { distStatus } from './dist-status.mjs';
import { checkRuntime } from './doctor-runtime.mjs';

const { values: options } = parseArgs({ options: {
  fix: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  'mcp-health': { type: 'string' }, 'plugin-root': { type: 'string' },
} });
if (options.help) {
  console.log(`用法：npm run doctor -- [--fix] [--mcp-health FILE] [--plugin-root DIR]

  --mcp-health FILE  当前宿主的 relay_health JSON 结果；旧 MCP 使用完整的 tools/list 响应
  --plugin-root DIR  只读对照该安装目录的运行构建清单和回执（默认使用本脚本所在插件）

  --fix  修复可安全处理的问题：
         · 构建清单不符且本地有开发依赖时重新构建 dist
         · 后台组件未运行时删除残留的套接字文件
         · 后台组件未运行时清理超过保留期的已结束任务并压缩 SQLite
           保留天数取 CODEX_RELAY_RETENTION_DAYS（默认 30，0 表示不清理）`);
  process.exit(0);
}
const fix = !!options.fix;

const root = fileURLToPath(new URL('../', import.meta.url));
const { engines, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const required = engines.node.replace(/^>=/, '').split('.').map(Number);
const current = process.versions.node.split('.').map(Number);
const differing = required.findIndex((part, i) => part !== current[i]);
const nodeSupported = differing === -1 || current[differing] > required[differing];

const failures = new Map();
function report(level, label, detail) {
  console.log(`[${level}] ${label} · ${detail}`);
  if (level === 'FAIL') failures.set(label, (failures.get(label) || 0) + 1);
  if (level === 'FIXED' && failures.has(label)) {
    const left = failures.get(label) - 1;
    if (left) failures.set(label, left); else failures.delete(label);
  }
  process.exitCode = failures.size ? 1 : 0;
}
const megabytes = bytes => (bytes / 1048576).toFixed(bytes < 10485760 ? 2 : 1) + ' MB';

function checkCommand(label, command, args, missingDetail) {
  const { status, signal, error, stdout, stderr } = spawnSync(command, args, {
    encoding: 'utf8', timeout: 5000, maxBuffer: 128 * 1024,
  });
  if (error?.code === 'ENOENT' && missingDetail) return report('WARN', label, missingDetail);
  const detail = `${command} ${((status === 0 ? stdout : stderr || stdout) || '').trim().split('\n')[0]}`.trim();
  if (error || status !== 0) report('FAIL', label, `${detail} · ${error?.message || signal || '退出码 ' + status}`);
  else report('OK', label, detail);
}

async function checkSocket() {
  let info;
  try { info = lstatSync(socketPath); }
  catch (error) {
    return error.code === 'ENOENT' ? ['WARN', '尚未创建，后台组件未监听此路径'] : ['FAIL', error.message];
  }
  if (!info.isSocket()) return ['FAIL', '路径已有其他类型的文件'];
  return new Promise(resolve => {
    const socket = net.createConnection(socketPath);
    const finish = (level, detail) => {
      socket.destroy();
      resolve([level, detail]);
    };
    socket.once('connect', () => finish('OK', '可连接'));
    socket.once('error', error => finish('WARN', '连接失败 ' + error.code));
    socket.setTimeout(1000, () => finish('WARN', '连接超时'));
  });
}

function checkLock(DatabaseSync, socketLevel) {
  const path = join(socketDir, 'worker.lock.sqlite');
  if (!existsSync(path)) { report('WARN', '后台锁', path + ' · 尚未创建'); return 'missing'; }
  let lock;
  try {
    lock = new DatabaseSync(path, { readOnly: true });
    lock.exec('PRAGMA busy_timeout=0');
    // The worker holds an exclusive transaction in this database while listening.
    lock.prepare('PRAGMA schema_version').get();
    report(socketLevel === 'OK' ? 'WARN' : 'OK', '后台锁',
      path + (socketLevel === 'OK' ? ' · 空闲，但套接字仍在监听' : ' · 空闲'));
    return 'idle';
  } catch (error) {
    const busy = error.errcode & 0xff;
    if (busy === 5 || busy === 6) { report('OK', '后台锁', path + ' · 已占用'); return 'busy'; }
    report('FAIL', '后台锁', path + ' · ' + error.message);
    return 'error';
  } finally { lock?.close(); }
}

function fileSize(path) {
  return [path, path + '-wal'].reduce((total, file) => total + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
}

// Read only the scheduling and retention fields. A full Store would write to this database.
function* retentionRows(db) {
  const statement = db.prepare(`SELECT id, json_extract(body, '$.status', '$.updated', '$.dependsOn',
    '$.targetReleasePending', '$.worktreeAcceptance.releasePending', '$.worktree',
    '$.worktreePath', '$.worktreeCleanedAt', '$.mergeStatus', '$.worktreeCleanupError') AS fields FROM tasks`);
  for (const { id, fields } of statement.iterate()) {
    const [status, updated, dependsOn, targetReleasePending, releasePending, worktree,
      worktreePath, worktreeCleanedAt, mergeStatus, worktreeCleanupError] = JSON.parse(fields);
    yield { id, status, updated, dependsOn, targetReleasePending, worktreeAcceptance:{ releasePending },
      worktree, worktreePath, worktreeCleanedAt, mergeStatus, worktreeCleanupError };
  }
}

function checkDatabase(DatabaseSync, path, days, retentionCandidates) {
  if (!existsSync(path)) { report('WARN', 'SQLite', path + ' · 尚未创建'); return 0; }
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF; BEGIN');
    const { userVersion, schema, counts } = inspectDatabase(db);
    const totals = Object.entries(counts).map(([name, total]) => name + '=' + total);
    const prunable = retentionCandidates(retentionRows(db), days).length;
    db.exec('COMMIT');
    report('OK', 'SQLite', `${path} · ${megabytes(fileSize(path))} · ${totals.length} 张表 · ${totals.join('，')} · schema=${schema} · user_version=${userVersion}`);
    return prunable;
  } catch (error) {
    report('FAIL', 'SQLite', path + ' · ' + error.message);
    return 0;
  } finally { db?.close(); }
}

async function pruneDatabase(DatabaseSync, path, days, lockState) {
  const label = '任务保留期';
  if (lockState === 'busy') return report('OK', label, '后台组件运行中，会每 6 小时自动清理');
  const { Store } = await import('../src/store.mjs');
  const dir = dirname(path);
  const lock = new DatabaseSync(join(dir, dataLockName));
  try {
    try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
    catch (error) {
      const code = error.errcode & 0xff;
      if (code === 5 || code === 6) return report('OK', label, '数据目录已占用 · ' + dir);
      throw error;
    }
    const before = fileSize(path);
    const store = new Store(dir);
    let removed;
    try { removed = store.prune(days); } finally { store.close(); }
    const db = new DatabaseSync(path);
    try { db.exec('PRAGMA busy_timeout=1000; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
    report('FIXED', label, `已清理 ${removed} 项已结束任务 · ${megabytes(before)} → ${megabytes(fileSize(path))}`);
  } finally { lock.close(); }
}

console.log('Codex 调度台诊断 · ' + version);
report(nodeSupported ? 'OK' : 'FAIL', 'Node.js', `${process.version}（要求 ${engines.node}）`);
checkCommand('Codex CLI', process.env.CODEX_RELAY_CODEX || 'codex', ['--version']);
const agentapi = process.env.CODEX_RELAY_AGENTAPI;
const agentapiRequired = agentapi || process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
checkCommand('agentapi', agentapi || 'agentapi', ['--help'], agentapiRequired ? undefined :
  '当前环境未找到，Antigravity 会将 agentapi 加入后台组件的 PATH');
function checkDist() {
  const { missing, changed } = distStatus(root);
  if (missing.length) report('FAIL', 'dist', '缺少 ' + missing.join('、') + ' · 请运行 npm run build');
  else if (changed.length) report('FAIL', 'dist', '构建清单不符 · ' + changed.join('、') + ' · 请运行 npm run build');
  else report('OK', 'dist', '构建清单与当前文件一致');
  return missing.length + changed.length === 0;
}
try {
  if (!checkDist() && fix) {
    if (!existsSync(join(root, 'node_modules', 'esbuild'))) {
      report('WARN', 'dist', '缺少开发依赖，无法自动构建 · 请在源码目录运行 npm ci 后再试');
    } else {
      const build = spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs')], { stdio: 'inherit', timeout: 300000 });
      if (build.status === 0 && distStatus(root).missing.length + distStatus(root).changed.length === 0)
        report('FIXED', 'dist', '已重新构建，构建清单与当前文件一致');
      else report('FAIL', 'dist', '自动构建失败 · ' + (build.error?.message || '退出码 ' + build.status));
    }
  }
} catch (error) { report('FAIL', 'dist', error.message); }

const [socketLevel, socketDetail] = await checkSocket();
report(socketLevel, '套接字', socketPath + ' · ' + socketDetail);
await checkRuntime(resolve(options['plugin-root'] ?? root), socketPath, options['mcp-health'], report);
if (nodeSupported) {
  const { DatabaseSync } = await import('node:sqlite');
  const { retentionDays, retentionCandidates } = await import('../src/store.mjs');
  const lockState = checkLock(DatabaseSync, socketLevel);
  if (fix && socketLevel === 'WARN' && lockState !== 'busy' && lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) {
    try { unlinkSync(socketPath); report('FIXED', '套接字', '已删除后台组件留下的套接字文件'); }
    catch (error) { report('FAIL', '套接字', '删除残留套接字失败 · ' + error.message); }
  }
  const days = retentionDays();
  const fallback = join(dataDir, 'tasks.sqlite');
  const host = join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'codex-relay', 'events', 'data', 'tasks.sqlite');
  const explicit = process.env.CODEX_RELAY_DATA || process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const paths = explicit ? [fallback] : [...new Set([host, fallback])].filter(existsSync);
  for (const path of paths.length ? paths : [host, fallback]) {
    const prunable = checkDatabase(DatabaseSync, path, days, retentionCandidates);
    if (!prunable) continue;
    if (!fix) { report('WARN', '任务保留期', `${prunable} 项已结束任务超过 ${days} 天 · 运行 npm run doctor -- --fix 清理`); continue; }
    try { await pruneDatabase(DatabaseSync, path, days, lockState); }
    catch (error) { report('FAIL', '任务保留期', path + ' · ' + error.message); }
  }
}
