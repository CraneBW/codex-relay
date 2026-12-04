import net from 'node:net';
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { dataDir, dataLockName, socketDir, socketPath, workerSocketDir } from '../../src/paths.mjs';
import { Store } from '../../src/store.mjs';
import { Supervisor } from '../../src/supervisor.mjs';
import { Notices } from '../../src/notices.mjs';
import { contextKey } from '../../src/context.mjs';
import { listTemplates } from '../../src/templates.mjs';
import { runningRuntime } from '../../src/runtime-health.mjs';
import { currentReplyRoute, installedLegacyReplyRoutes, isDesktopReplyRoute, isDshReplyRoute } from '../../src/reply-route.mjs';
import { startNoticeSender } from '../../src/notice-transport.mjs';
import { lockDirectory, prepareSocketDirectory } from '../../src/ipc.mjs';

const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
const runtime = runningRuntime(pluginRoot, 'worker');
process.umask(0o077);
if (socketDir !== workerSocketDir) throw Error('套接字目录已由旧 worker 占用：' + socketDir + '。退出旧 worker 后重启会使用 ' + workerSocketDir);
prepareSocketDirectory(socketDir);
const replyRoute = currentReplyRoute();
const desktopRoute = isDesktopReplyRoute(replyRoute);
const antigravityRoute = replyRoute && !desktopRoute && !isDshReplyRoute(replyRoute);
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
const store = new Store(dataDir);
if (antigravityRoute) {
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
const notices = new Notices(store, { transport:desktopTransport, routeRequired:!!replyRoute ||
  process.platform === 'linux' && !!process.env.ANTIGRAVITY_LS_ADDRESS });
const sockets = new Set();
const server = net.createServer(socket => {
  sockets.add(socket); socket.setEncoding('utf8');
  const active = new Map();
  let mode, input = '';
  socket.on('error', () => {});
  socket.on('close', () => {
    sockets.delete(socket);
    for (const controller of active.values()) controller?.abort();
  });
  async function respond({ id, method: wireMethod, args = {} }, legacy) {
    const method = typeof wireMethod === 'string' ? wireMethod.replace(/^v[234567]\//, '') : wireMethod;
    const controller = (method === 'board' && args?.revision || method === 'desktopWait') ? new AbortController() : null;
    active.set(id, controller);
    let response;
    try {
      let result;
      if (supervisor.closing) throw Error('反重力正在关闭，进度已保存。');
      if (method === 'health') result = runtime;
      else if (method === 'releaseInfo') result = { buildId: runtime.buildId, version: runtime.version };
      else if (method === 'dispatch') result = await supervisor.dispatch(args);
      else if (method === 'discuss') result = await supervisor.dispatch(args, true);
      else if (method === 'control') result = await supervisor.control(args);
      else if (method === 'adopt') result = await supervisor.adopt(args);
      else if (method === 'inspect') result = supervisor.inspect(args);
      else if (method === 'handoffStop' && !desktopRoute) result = notices.onStop(args);
      else if (method === 'desktopWait' && desktopRoute) {
        const deadline = AbortSignal.timeout(18000);
        const signal = AbortSignal.any([controller.signal, deadline]);
        for (;;) {
          const revision = store.revision;
          result = supervisor.inspect(args);
          if (signal.aborted || !['queued','starting','running','stopping'].includes(result.status)) break;
          await store.wait(revision, signal);
        }
      }
      else if (method === 'templates') result = { templates: listTemplates() };
      else if (method === 'board') {
        if (controller) await store.wait(args.revision, controller.signal);
        if (controller?.signal.aborted) return;
        result = store.board(args);
      } else throw Error('未知方法。');
      response = { result };
    } catch (e) { response = { error: e.message, errorDetails: e.details }; }
    finally { active.delete(id); }
    if (socket.destroyed || socket.writableEnded) return;
    if (legacy) socket.end(JSON.stringify(response) + '\n');
    else socket.write(JSON.stringify({ id, ...response }) + '\n');
  }
  const receive = part => {
    input += part;
    let start = 0, newline;
    while ((newline = input.indexOf('\n', start)) !== -1) {
      if (newline - start > 256000) { socket.destroy(); return; }
      let request;
      try {
        request = JSON.parse(input.slice(start, newline));
        if (!request || typeof request !== 'object') throw Error('无效请求。');
      } catch (error) {
        socket.end(JSON.stringify({ error: error.message }) + '\n');
        return;
      }
      start = newline + 1;
      const legacy = !Object.hasOwn(request, 'id');
      mode ??= legacy ? 'legacy' : 'multiplex';
      if (mode === 'legacy') {
        socket.off('data', receive);
        void respond(request, true);
        return;
      }
      if (legacy) { socket.destroy(); return; }
      if (request.cancel === true) active.get(request.id)?.abort();
      else if (!active.has(request.id)) void respond(request, false);
    }
    input = input.slice(start);
    if (input.length > 256000) socket.destroy();
  };
  socket.on('data', receive);
});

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
notices.recover();
prune();
if (!quitting) server.listen(socketPath, () => { chmodSync(socketPath, 0o600); notices.signal(); });
