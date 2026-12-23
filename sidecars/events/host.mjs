import { fileURLToPath } from 'node:url';
import { dataDir, socketDir } from '../../src/paths.mjs';
import { lockDirectory } from '../../src/ipc.mjs';
import { startNoticeSender } from '../../src/notice-transport.mjs';
import { currentReplyRoute } from '../../src/reply-route.mjs';
import { announceRoute, ensureService, hostMode } from '../../src/worker-service.mjs';

process.umask(0o077);
const root = fileURLToPath(new URL('../../', import.meta.url));
// Like the matching MCP entry, this file is only the Antigravity sidecar.
// A Mac launch from the Dock may omit the language server environment.
if (process.platform === 'darwin') process.env.CODEX_RELAY_CONVERSATION_RECEIPTS ??= '1';
const route = currentReplyRoute();
const mode = hostMode(!!route && !process.env.CODEX_RELAY_SOCKET_DIR);
const lifetime = new AbortController();
const stop = () => lifetime.abort();
const removeHandlers = () => {
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

async function serve() {
  const signal = lifetime.signal;
  if (mode === 'service' && !route) throw Error('独立服务需要可信的宿主回传地址。');
  const service = route && await ensureService({ root, profile:'ag', data:dataDir, directory:socketDir, signal, mode });
  signal.throwIfAborted();
  if (!service) {
    removeHandlers();
    return import(new URL('./worker.mjs', import.meta.url).href);
  }
  const lock = lockDirectory(socketDir, 'n-' + route + '.sqlite');
  if (!lock) throw Error('此反重力后台已有通知发送端。');
  let close;
  try {
    close = await startNoticeSender(route, { directory:socketDir });
    await announceRoute(socketDir, route, signal);
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once:true }));
  } finally {
    try { await close?.(); } finally { lock.close(); }
  }
}

try { await serve(); }
catch (error) { if (!lifetime.signal.aborted) throw error; }
finally { removeHandlers(); }
