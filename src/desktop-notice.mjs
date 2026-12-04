import { lstatSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import WebSocket from 'ws';
import { version } from './version.mjs';

const unavailable = message => Object.assign(Error(message), { code:'RELAY_REPLY_ROUTE_UNAVAILABLE' });

export function verifySocket(path) {
  if (!path) throw unavailable('Codex 桌面未配置共享 App Server 套接字。');
  try {
    const uid = process.getuid();
    const privateDirectory = path => {
      const directory = lstatSync(path);
      return directory.isDirectory() && directory.uid === uid && !(directory.mode & 0o077);
    };
    // Some Codex builds use a private symlink to their bounded-length listener.
    const alias = lstatSync(path);
    const target = realpathSync(path);
    const socket = lstatSync(target);
    if (alias.uid === uid && privateDirectory(dirname(path)) && privateDirectory(dirname(target)) &&
        socket.isSocket() && socket.uid === uid && !(socket.mode & 0o077)) return target;
  } catch (error) {
    if (error.code === 'ENOENT') throw unavailable('Codex 桌面尚未启动共享 App Server，通知将在连接恢复后投递。');
    throw error;
  }
  throw unavailable('Codex 桌面共享套接字须由当前用户独享。');
}

export function desktopWebSocket(path) {
  const socket = verifySocket(path);
  return new WebSocket('ws://localhost/rpc', {
    createConnection:() => createConnection({ path:socket }),
    handshakeTimeout:2500, perMessageDeflate:false, maxPayload:20 * 1024 * 1024,
  });
}

/** A short-lived client for the very same local App Server used by Community. */
async function withDesktop(path, signal, operation) {
  signal.throwIfAborted();
  const ws = desktopWebSocket(path);
  let nextId = 0, connected = false;
  const waiting = new Map();
  const lost = () => unavailable('Codex 桌面共享连接已断开，通知将在连接恢复后投递。');
  const disconnect = () => {
    for (const reject of waiting.values()) reject(lost());
  };
  ws.on('error', disconnect);
  ws.on('close', disconnect);
  const abort = () => ws.terminate();
  signal.addEventListener('abort', abort, { once:true });
  try {
    await new Promise((resolve,reject) => {
      ws.once('open', resolve);
      ws.once('close', () => reject(lost()));
      ws.once('error', () => reject(lost()));
    });
    connected = true;
    ws.on('message', data => {
      let reply;
      try { reply = JSON.parse(data.toString()); } catch { return; }
      const pending = waiting.get(reply.id);
      if (pending) pending(null, reply);
    });
    async function rpc(method, params) {
      signal.throwIfAborted();
      const id = ++nextId;
      const result = await new Promise((resolve,reject) => {
        const finish = (error, reply) => {
          waiting.delete(id);
          clearTimeout(timer);
          if (error) reject(error);
          else if (reply.error) reject(Object.assign(Error(reply.error.message), { rpc:reply.error }));
          else resolve(reply.result);
        };
        const timer = setTimeout(() => finish(lost()), 6500);
        waiting.set(id, finish);
        ws.send(JSON.stringify({ method, id, params }), error => { if (error) finish(lost()); });
      });
      return result;
    }
    await rpc('initialize', { clientInfo:{ name:'codex_relay_desktop', title:'Codex Relay', version } });
    ws.send(JSON.stringify({ method:'initialized' }));
    return await operation(rpc);
  } finally {
    signal.removeEventListener('abort', abort);
    if (connected && ws.readyState === WebSocket.OPEN) ws.close();
    else ws.terminate();
  }
}

export function createDesktopNoticeSender(path) {
  const conversations = new Map();
  return async (_route, threadId, message, signal) => {
    const previous = conversations.get(threadId);
    const delivered = (previous ?? Promise.resolve()).catch(() => {}).then(() =>
      withDesktop(path, signal, async rpc => {
        const { thread } = await rpc('thread/read',{ threadId, includeTurns:false });
        if (thread?.id !== threadId) throw unavailable('桌面后台没有验证原派单对话。');
        if (thread.status?.type === 'notLoaded') {
          const resumed = await rpc('thread/resume',{ threadId });
          if (resumed.thread?.id !== threadId) throw unavailable('桌面后台无法恢复原派单对话。');
        }
        await rpc('turn/start', { threadId, input:[], turnTrigger:'codex_relay_notice',
          toolOutput:{ name:'codex_relay_notice', output:message, retain:true },
        });
      }));
    conversations.set(threadId, delivered);
    try { await delivered; }
    finally { if (conversations.get(threadId) === delivered) conversations.delete(threadId); }
  };
}
