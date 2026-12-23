import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { replyRouteLabel, validReplyRoute } from './reply-route.mjs';

const exec = promisify(execFile);
const timeout = 60000;
const maxFrame = 96 * 1024;
const routePath = (route, directory) => join(directory, 'n-' + route + '.sock');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const routeUnavailable = 'RELAY_REPLY_ROUTE_UNAVAILABLE';
const unavailable = route => Object.assign(Error(route
  ? replyRouteLabel(route) + '未连接，通知将在后台恢复后继续投递。'
  : '任务尚未记录派单后台，请在负责的原会话打开本轮结果或显式接管。'), { code:routeUnavailable });

async function agentNotice(target, message, signal) {
  const override = process.env.CODEX_RELAY_AGENTAPI;
  const bundled = !override && process.env.ANTIGRAVITY_AGENTAPI_EXE;
  // Use this sidecar's bundled executable and environment instead of the shared PATH wrapper.
  const { stdout } = await exec(override || bundled || 'agentapi', [...(bundled ? ['agentapi'] : []), 'send-message', target, message],
    { signal, timeout, killSignal:'SIGKILL', maxBuffer:64 * 1024 });
  let reply;
  try { reply = JSON.parse(stdout); } catch { /* A legacy helper can acknowledge with only its exit status. */ }
  if (reply?.error) throw Error(String(reply.error));
}

function firstFrame(socket, signal) {
  return new Promise((resolve, reject) => {
    let input = '';
    const finish = (error, frame) => {
      socket.off('data', receive).off('error', finish).off('end', ended);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(frame);
    };
    const ended = () => finish(Object.assign(Error('通知连接已断开。'), { code:'EPIPE' }));
    const abort = () => finish(signal.reason);
    const receive = part => {
      input += part;
      if (input.length > maxFrame) finish(Error('通知消息超过长度上限。'));
      else if (input.includes('\n')) {
        try { finish(null, JSON.parse(input.slice(0, input.indexOf('\n')))); }
        catch (error) { finish(error); }
      }
    };
    if (signal?.aborted) { reject(signal.reason); return; }
    socket.setEncoding('utf8').on('data', receive).once('error', finish).once('end', ended);
    signal?.addEventListener('abort', abort, { once:true });
  });
}

// The caller holds this route's lock. Only this process uses the host credentials it inherited.
export async function startNoticeSender(route, { directory, deliver = agentNotice }) {
  const path = routePath(route, directory);
  try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const connections = new Set();
  const server = net.createServer(socket => {
    connections.add(socket);
    const controller = new AbortController();
    socket.on('error', () => {});
    socket.once('close', () => { connections.delete(socket); controller.abort(); });
    socket.setTimeout(timeout + 2000, () => socket.destroy());
    void (async () => {
      try {
        const { target, message } = await firstFrame(socket, controller.signal);
        if (typeof target !== 'string' || !uuid.test(target) || typeof message !== 'string' || !message)
          throw Error('无效的通知请求。');
        try { await deliver(target, message, controller.signal); }
        catch (error) {
          // Wait for the host to reconnect with its helper. A missing
          // executable cannot have received (or acknowledged) a message.
          if (deliver === agentNotice && error.code === 'ENOENT' && error.syscall?.startsWith('spawn '))
            throw Object.assign(Error(replyRouteLabel(route) + '的 agentapi 未找到，等待该后台恢复。'),
              { code:routeUnavailable });
          throw error;
        }
        if (!socket.destroyed) socket.end('{"ok":true}\n');
      } catch (error) {
        if (!socket.destroyed) {
          const waiting = error.code === routeUnavailable;
          socket.end(JSON.stringify({
            error:String(error.stderr || (waiting ? error.message : error.code || error.message)).slice(0, 450),
            ...(waiting ? { code:routeUnavailable } : {}),
          }) + '\n');
        }
      }
    })();
  });
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
  return async () => {
    const stopped = once(server, 'close');
    server.close();
    for (const socket of connections) socket.destroy();
    await stopped;
  };
}

export async function sendNotice(route, target, message, signal, routeRequired = false) {
  if (!route && !routeRequired) return agentNotice(target, message, signal);
  if (!validReplyRoute(route)) throw unavailable();
  const deadline = AbortSignal.timeout(timeout + 3000);
  const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  operation.throwIfAborted();
  const { socketDir } = await import('./paths.mjs');
  operation.throwIfAborted();
  const socket = net.createConnection(routePath(route, socketDir));
  socket.on('error', () => {});
  try {
    const reply = firstFrame(socket, operation);
    socket.once('connect', () => socket.write(JSON.stringify({ target, message }) + '\n'));
    const result = await reply;
    if (result?.ok !== true) throw Object.assign(Error(result?.error || '通知后台响应无效。'),
      result?.code === routeUnavailable ? { code:routeUnavailable } : {});
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code)) throw unavailable(route);
    throw error;
  } finally { socket.destroy(); }
}
