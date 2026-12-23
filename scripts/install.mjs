import { chmodSync, cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkHostEntries, fingerprint, verifiedPayload } from './dist-status.mjs';
import { applySettings, assertLegacyMcpStopped, atomicWrite, unknownFiles, InstallTransaction, metadataName, object, readText, receiptName,
  runtimePaths, stat, withWorkerStopped, workerInfo } from './install-transaction.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const launcher = 'scripts/run-node.sh', manifest = 'dist/runtime-manifest.json';
const { values:args } = parseArgs({ options:{
  'config-dir':{ type:'string' }, 'allow-stale-dist':{ type:'boolean' }, rollback:{ type:'boolean' },
} });
const defaultConfig = join(homedir(), '.gemini', 'config');
const config = resolve(args['config-dir'] || defaultConfig);
const runtime = await runtimePaths(config !== defaultConfig);
const localChange = path => Error('检测到本地修改，请先保存 ' + path);

function readSettings(path) {
  const original = readText(path), settings = original === null ? {} : JSON.parse(original);
  if (!object(settings) || (settings.sidecars != null && !object(settings.sidecars))) throw Error('config.json 的 sidecars 格式异常，安装已停止。');
  settings.sidecars ||= {};
  const key = 'codex-relay/events';
  if (settings.sidecars[key] != null && !object(settings.sidecars[key])) throw Error('现有后台组件配置格式异常。');
  if (settings.sidecars[key]?.enabled === true) return null;
  settings.sidecars[key] = { ...settings.sidecars[key], enabled:true };
  return { original, next:JSON.stringify(settings, null, 2) + '\n', mode:(stat(path)?.mode ?? 0o600) & 0o777 };
}

function managedPath(base, name) {
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..') || [receiptName, metadataName].includes(name))
    throw Error('安装清单包含无效路径 ' + name);
  let path = base;
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const info = stat(path);
    if (!info) return null;
    if (i === parts.length - 1 ? !info.isFile() : !info.isDirectory()) throw localChange(path);
  }
  return path;
}

function receiptAt(base) {
  const path = join(base, receiptName), info = stat(path);
  if (!info) return {};
  if (!info.isFile()) throw localChange(path);
  const files = JSON.parse(readFileSync(path, 'utf8'));
  if (!object(files)) throw Error('安装清单格式异常 ' + path);
  return files;
}

function metadataAt(base) {
  const path = join(base, metadataName);
  if (stat(path) && !stat(path).isFile()) throw localChange(path);
  const text = readText(path);
  if (text !== null) {
    const meta = JSON.parse(text);
    if (!object(meta) || typeof meta.version !== 'string' || typeof meta.buildId !== 'string') throw localChange(path);
    return meta;
  }
  const pkg = readText(join(base, 'package.json'));
  return { version:pkg ? JSON.parse(pkg).version : 'unknown', buildId:null, commit:null };
}

// A previous release may have left some files missing, or already copied part of this release.
function inspectInstalled(base, incoming) {
  const previous = receiptAt(base), oldFiles = Object.create(null);
  let changed = !stat(base);
  const obsolete = Object.keys(previous).filter(name => !Object.hasOwn(incoming, name));
  for (const name of [...obsolete, ...Object.keys(incoming)]) {
    const path = managedPath(base, name);
    const hash = path && fingerprint(path);
    if (hash !== null && hash !== previous[name] && hash !== incoming[name]) throw localChange(join(base, name));
    if (hash !== null) oldFiles[name] = hash;
    if (hash !== incoming[name] || previous[name] !== incoming[name]) changed = true;
  }
  return { changed, oldFiles, previous };
}

function verifyFiles(base, files) {
  for (const [name, expected] of Object.entries(files)) {
    const path = managedPath(base, name);
    if (!path || fingerprint(path) !== expected) throw Error('安装文件校验失败 ' + join(base, name));
  }
}

// Preserve partial installations as exact recovery evidence, but never offer one as runnable.
function rollbackIssue(base, files, previous, metadata) {
  if (!Object.keys(previous).length) return '缺少旧版文件回执';
  for (const [name, hash] of Object.entries(previous)) {
    if (files[name] !== hash) return '旧版回执不符 ' + name;
  }
  try {
    if (metadata?.buildId || stat(join(base, manifest))) {
      const verified = verifiedPayload(base, { allowStale:true, previousInstall:true });
      if (verified.buildId !== metadata?.buildId || verified.version !== metadata.version) return '旧版构建标识不符';
      if (verified.commit !== null && verified.commit !== metadata.commit) return '旧版提交标识不符';
      for (const [name, hash] of Object.entries(verified.files)) {
        if (previous[name] !== hash) return '旧版运行时清单不符 ' + name;
      }
    } else {
      for (const name of ['plugin.json', 'mcp_config.json', 'hooks.json', 'dist/server.cjs', 'dist/board.html',
        'sidecars/events/sidecar.json', 'sidecars/events/worker.mjs', 'scripts/run-node.sh', 'scripts/install.mjs']) {
        if (!previous[name]) return '旧版安装缺少 ' + name;
      }
      // Older releases need only the hooks they declare. Their flat receipts may
      // themselves omit a declared command, as happened with early Stop snapshots.
      checkHostEntries(base, previous, { requireStop:false });
      const recorded = readText(join(base, 'dist/build-manifest.json'));
      for (const [name, hash] of Object.entries(recorded ? JSON.parse(recorded) : {})) {
        if (previous[name] !== hash) return '旧版构建清单不符 ' + name;
      }
    }
  } catch (error) { return error.message; }
  return null;
}

function restoredPayload(tx) {
  const backup = tx.lastBackup(), source = join(backup, 'plugin');
  const { files, version, buildId, commit, rollbackUnavailable } = JSON.parse(readFileSync(join(backup, 'backup.json'), 'utf8'));
  if (rollbackUnavailable) throw Error('旧版备份不完整，无法自动回滚 · ' + rollbackUnavailable + ' · ' + backup);
  if (!object(files)) throw Error('旧版本备份清单格式异常 ' + backup);
  verifyFiles(source, files);
  const receipt = receiptAt(source);
  const issue = rollbackIssue(source, files, receipt, { version, buildId, commit });
  if (issue) throw Error('旧版备份校验失败 · ' + issue + ' · ' + backup);
  console.log('回滚来源 ' + backup);
  return { source, files, receipt, version, buildId, commit };
}

function stageRelease(tx, release, managed) {
  tx.begin();
  for (const name of Object.keys(release.files)) {
    const path = join(tx.stage, name);
    mkdirSync(dirname(path), { recursive:true });
    if (name === manifest && typeof release.manifestText === 'string') writeFileSync(path, release.manifestText);
    else cpSync(join(release.source, name), path, { preserveTimestamps:true });
  }
  const locals = stat(tx.destination) ? unknownFiles(tx.destination, managed, tx.stage) : '{}';
  if (unknownFiles(tx.stage, managed) !== locals) throw localChange(tx.destination);
  writeFileSync(join(tx.stage, receiptName), JSON.stringify(release.receipt || release.files), { mode:0o600 });
  verifyFiles(tx.stage, release.files);
  return locals;
}

async function report(target, identity) {
  console.log('插件目录 ' + target + '\n已安装版本 ' + identity.version + ' · buildId=' + (identity.buildId || 'unknown') +
    ' · commit=' + (identity.commit || 'unknown'));
  try {
    const { info } = await workerInfo(runtime.socket);
    if (identity.buildId && info?.version === identity.version && info?.buildId === identity.buildId) {
      console.log('activation=verified · 正在运行的后台组件已确认此版本与 buildId。');
      return;
    }
    if (info?.version) console.log('正在运行的后台版本 ' + info.version + ' · buildId=' + (info.buildId || 'unknown'));
  } catch (error) { console.log('后台探测 ' + error.message); }
  console.log(args.rollback ? 'activation=pending · 重新打开 Antigravity 后核对回退版本与历史任务。' :
    'activation=pending · 打开或重启 Antigravity 后，再次运行安装命令以核对后台版本。');
}

const fromSource = args.rollback ? null : { ...verifiedPayload(root, { allowStale:Boolean(args['allow-stale-dist']) }), source:root };
const tx = new InstallTransaction(config);
try {
  if (tx.requiresRecovery()) await withWorkerStopped(runtime, () => tx.recover());
  else tx.recover();
  const release = fromSource || restoredPayload(tx);
  const { version, buildId, commit } = release;
  const metadata = { version, buildId, commit };
  const destInfo = stat(tx.destination);
  const inPlace = !args.rollback && destInfo && realpathSync.native(tx.destination) === realpathSync.native(root);
  // Users may run the installer directly from a development checkout already
  // linked or placed in plugins/. Keep its Git index and working tree in place.
  const ownCheckout = inPlace && !realpathSync.native(root).startsWith(realpathSync.native(tx.state) + '/generations/');
  if (!ownCheckout) tx.activeGeneration();
  const settings = args.rollback ? null : readSettings(tx.configFile);
  const before = inspectInstalled(tx.destination, ownCheckout ? { ...release.files, [manifest]:fingerprint(join(root, manifest)) } : release.files);
  const oldMeta = destInfo ? metadataAt(tx.destination) : null;
  if (inPlace && oldMeta?.buildId === buildId && metadata.commit === null) metadata.commit = oldMeta.commit;
  const identityChanged = oldMeta?.buildId !== buildId || oldMeta?.commit !== metadata.commit;
  const checkLegacySession = () => {
    if (oldMeta && !oldMeta.buildId) assertLegacyMcpStopped(tx.destination);
  };
  const launcherPath = join(tx.destination, launcher);
  const launcherMode = stat(join(release.source, launcher))?.mode;
  const modeChanged = launcherMode !== undefined && (stat(launcherPath)?.mode & 0o111) !== (launcherMode & 0o111);
  if (ownCheckout && (before.changed || identityChanged)) {
    await withWorkerStopped(runtime, () => {
      checkLegacySession();
      if (fingerprint(join(root, manifest)) !== release.files[manifest])
        atomicWrite(join(root, manifest), release.manifestText, 0o644);
      verifyFiles(root, release.files);
      atomicWrite(join(root, receiptName), JSON.stringify(release.files));
      atomicWrite(join(root, metadataName), JSON.stringify({ ...metadata, migrationVersion:1, previous:null }, null, 2) + '\n');
      applySettings(tx.configFile, settings);
    });
  } else if (before.changed || modeChanged || identityChanged) {
    try {
      const managed = new Set([...Object.keys(before.previous), ...Object.keys(release.files)]);
      const locals = stageRelease(tx, release, managed);
      if (launcherMode !== undefined) chmodSync(join(tx.stage, launcher), launcherMode & 0o777);
      await withWorkerStopped(runtime, () => {
        try {
          checkLegacySession();
          const latest = inspectInstalled(tx.destination, release.files);
          if (JSON.stringify(latest.oldFiles) !== JSON.stringify(before.oldFiles)) throw localChange(tx.destination);
          const rollbackUnavailable = destInfo && rollbackIssue(tx.destination, before.oldFiles, before.previous, oldMeta);
          tx.switch({ ...oldMeta, files:before.oldFiles, rollbackUnavailable }, settings, runtime, metadata, old => {
            checkLegacySession();
            if (unknownFiles(old, managed) !== locals) throw localChange(tx.destination);
            const saved = inspectInstalled(old, release.files);
            if (JSON.stringify(saved.oldFiles) !== JSON.stringify(before.oldFiles) ||
                JSON.stringify(saved.previous) !== JSON.stringify(before.previous)) throw localChange(tx.destination);
          });
        } finally { tx.recover(); }
      });
    } finally { if (!stat(tx.journal)) tx.recover(); }
  } else applySettings(tx.configFile, settings);
  await report(tx.destination, metadata);
} finally { tx.lock.close(); }
