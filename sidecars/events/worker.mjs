import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { dataDir, dataLockName, socketDir, socketPath, workerSocketDir } from '../../src/paths.mjs';
import { Hub } from '../../src/hub.mjs';
import { Store } from '../../src/store.mjs';
import { Supervisor } from '../../src/supervisor.mjs';
import { Notices } from '../../src/notices.mjs';
import { contextKey } from '../../src/context.mjs';
import { runningRuntime } from '../../src/runtime-health.mjs';
import { currentReplyRoute, installedLegacyReplyRoutes, isDesktopReplyRoute, isDshReplyRoute } from '../../src/reply-route.mjs';
import { startNoticeSender } from '../../src/notice-transport.mjs';
import { lockDirectory, prepareSocketDirectory } from '../../src/ipc.mjs';
import { createRpcServer } from './rpc.mjs';
import { serviceName } from '../../src/worker-service.mjs';

const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
const runtime = runningRuntime(pluginRoot, 'worker');
process.umask(0o077);
if (socketDir !== workerSocketDir) throw Error('套接字目录已由旧 worker 占用：' + socketDir + '。退出旧 worker 后重启会使用 ' + workerSocketDir);
prepareSocketDirectory(socketDir);
const terminal = process.env.CODEX_RELAY_TERMINAL === '1';
const managed = process.env.CODEX_RELAY_SERVICE;
const replyRoute = terminal || managed ? undefined : currentReplyRoute();
const desktopRoute = isDesktopReplyRoute(replyRoute);
const antigravityRoute = replyRoute && !desktopRoute && !isDshReplyRoute(replyRoute);
runtime.executionOwner = managed ? process.platform === 'darwin' ? 'launchd' : 'systemd' :
  terminal ? 'terminal' : desktopRoute ? 'desktop' : 'inline';
runtime.jobScopes = process.platform === 'linux' && process.env.CODEX_RELAY_JOB_SCOPES === '1';
if (managed) runtime.service = serviceName(managed, dataDir, socketDir);
const startup = new AbortController();
const stopStartup = () => startup.abort();
process.on('SIGTERM', stopStartup);
process.on('SIGINT', stopStartup);
let closeSender, senderLock;
async function acquireWorker() {
  mkdirSync(dataDir, { recursive:true, mode:0o700 });
  for (;;) {
    startup.signal.throwIfAborted();
    const lock = lockDirectory(socketDir, 'worker.lock.sqlite');
    if (lock) {
      // The same task database can be reached through different runtime directories.
      const dataLock = lockDirectory(dataDir, dataLockName);
      if (dataLock) return { lock, dataLock };
      lock.close();
      if (!replyRoute) throw Error('数据目录已由另一 worker 占用：' + dataDir);
    } else if (!replyRoute) throw Error('套接字目录已由另一 worker 占用：' + socketDir);
    await delay(1000, undefined, { signal:startup.signal });
  }
}
async function stopSender() {
  try { await closeSender?.(); }
  finally { senderLock?.close(); }
}
let lock, dataLock;
try {
  if (antigravityRoute) {
    senderLock = lockDirectory(socketDir, 'n-' + replyRoute + '.sqlite');
    if (!senderLock) throw Error('此反重力后台已有通知发送端。');
    closeSender = await startNoticeSender(replyRoute, { directory:socketDir });
  }
  ({ lock, dataLock } = await acquireWorker());
} catch (error) {
  await stopSender();
  if (startup.signal.aborted) process.exit(0);
  throw error;
}
writeFileSync(contextKey, randomBytes(32), { mode: 0o600 });
try { unlinkSync(socketPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const role = terminal ? 'cli' : managed || (desktopRoute ? 'desktop' : isDshReplyRoute(replyRoute) ? 'dsh' : 'ag');
const store = new Store(dataDir, new Hub(dataDir, role));
if (antigravityRoute || managed === 'ag') {
  const repaired = store.repairReplyRoutes(installedLegacyReplyRoutes(pluginRoot));
  if (repaired) console.error(`[codex-relay] 已修复 ${repaired} 项历史任务的回传地址`);
}
store.changes.on('storage', status => {
  if (status.degraded) console.error(`[codex-relay] SQLite 预览写入失败，存储降级（任务 ${status.taskId}）：${status.message}`);
  else console.error('[codex-relay] SQLite 写入已恢复');
});
const supervisor = new Supervisor(store);
const desktopTransport = desktopRoute
  ? (await import(new URL('../../dist/desktop-notice.cjs', import.meta.url).href)).default.createDesktopNoticeSender(process.env.CODEX_RELAY_DESKTOP_SOCKET)
  : undefined;
const notices = new Notices(store, { transport:desktopTransport, routeRequired:!!replyRoute || !!managed ||
  process.platform === 'linux' && !!process.env.ANTIGRAVITY_LS_ADDRESS });
// The terminal is a pull-only inbox. Never send its tasks to a chat host.
if (terminal) notices.close();
const sockets = new Set();
const server = createRpcServer({ supervisor, store, notices, runtime, sockets, desktopRoute, terminal });

const pruneIntervalMs = 6 * 3600000;
function prune() {
  try {
    const removed = store.prune();
    if (removed) console.error(`[codex-relay] 已清理 ${removed} 项超过保留期的已结束任务`);
  } catch (error) { console.error('[codex-relay] 清理已结束任务失败', error); }
}
const pruneTimer = setInterval(prune, pruneIntervalMs);
pruneTimer.unref();

let quitting = false;
async function quit() {
  if (quitting) return;
  quitting = true;
  clearInterval(pruneTimer);
  notices.close(); supervisor.closing = true;
  if (server.listening) server.close();
  for (const socket of sockets) socket.destroy();
  let exitCode = 0;
  try { await supervisor.stop(); }
  catch (error) {
    exitCode = 1;
    console.error('[codex-relay] 已停止执行，部分任务将从最后一次持久化记录恢复', error.message);
  }
  try { unlinkSync(socketPath); } catch {}
  store.close();
  dataLock.close();
  await stopSender();
  lock.close();
  process.exit(exitCode);
}
process.on('SIGTERM', () => void quit());
process.on('SIGINT', () => void quit());
process.off('SIGTERM', stopStartup);
process.off('SIGINT', stopStartup);
await supervisor.recover();
if (!terminal) notices.recover();
prune();
if (!quitting) server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600);
  if (!terminal) notices.signal();
  supervisor.startMaintenance();
});
