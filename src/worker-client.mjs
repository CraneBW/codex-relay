import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { conversationReceipt } from './receipts.mjs';
import { astra } from './models.mjs';

const disconnected = () => Error('任务进程连接已断开。');
const frame = packet => JSON.stringify(packet) + '\n';

function socketError(error) {
  return ['ENOENT', 'ECONNREFUSED'].includes(error.code)
    ? Error('任务进程未连接。请启用 codex-relay/events 后台组件，并检查反重力能找到 node 和 codex。')
    : error;
}

function readFrames(socket, receive) {
  let input = '';
  socket.setEncoding('utf8');
  socket.on('data', part => {
    input += part;
    let start = 0, newline;
    try {
      while (!socket.destroyed && (newline = input.indexOf('\n', start)) !== -1) {
        receive(JSON.parse(input.slice(start, newline)));
        start = newline + 1;
      }
    } catch (error) {
      socket.destroy(error);
    }
    input = input.slice(start);
  });
}

export class WorkerClient {
  #connection;
  #legacySockets = new Set();
  #index = 0;
  #closed = false;

  constructor(path, pluginRoot) {
    this.path = path;
    if (!pluginRoot) return;
    try {
      const metadata = JSON.parse(readFileSync(join(pluginRoot, '.codex-relay-release.json'), 'utf8'));
      if (!/^[0-9a-f]{64}$/.test(metadata.buildId)) throw Error('插件安装回执中的 buildId 无效。');
      this.buildId = metadata.buildId;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  #path() { return typeof this.path === 'function' ? this.path() : this.path; }

  request(method, args, signal, { compact = false } = {}) {
    const requiresV13 = method === 'inspect' && (args.replyOffset !== undefined || args.replyKey !== undefined) ||
      method === 'control' && args.note?.length > 10000;
    // Older workers silently force all new discussions onto 6.2/max.
    const requiresV12 = method === 'discuss' || (method === 'dispatch' || method === 'control' && args.action === 'resume') &&
      (args.model === astra || args.effort === 'persistent');
    const requiresV11 = method === 'control' && args.items !== undefined;
    const requiresV10 = method === 'dispatch' && args.inputFiles !== undefined;
    const requiresV9 = method === 'inspect' && args.items !== undefined;
    const requiresV8 = method === 'dispatch' && args.goalMode === true;
    const requiresV7 = args.replyRoute !== undefined;
    const requiresV6 = (method === 'control' && (args.waitForMerge !== undefined || args.resumeIntent !== undefined)) ||
      (method === 'board' && args.workspaceHost !== undefined) || (method === 'inspect' && args.waitForUser !== undefined);
    const requiresV5 = method === 'adopt' && args.scope !== undefined;
    const requiresV4 = method === 'inspect' && args.acknowledge;
    // Guard new return options and ownership/acceptance checks against older workers.
    const requiresV3 = args.notifyGroup !== undefined && ['dispatch', 'discuss', 'control'].includes(method) ||
      method === 'adopt' && (args.id !== undefined || args.fromOrigin !== undefined) ||
      method === 'control' && args.action === 'accept' ||
      method === 'inspect' && args.review && args.expectedNotice;
    const requiresUpdatedWorker = (['dispatch', 'discuss'].includes(method) && args.host && args.host !== 'local') ||
      (method === 'control' && args.action === 'resume') || (method === 'inspect' && args.review) || method === 'adopt';
    const wireMethod = requiresV13 ? 'v13/' + method : requiresV12 ? 'v12/' + method : requiresV11 ? 'v11/' + method : requiresV10 ? 'v10/' + method :
      requiresV9 ? 'v9/' + method : requiresV8 ? 'v8/' + method : requiresV7 ? 'v7/' + method : requiresV6 ? 'v6/' + method : requiresV5 ? 'v5/' + method : requiresV4 ? 'v4/' + method :
      requiresV3 ? 'v3/' + method : requiresUpdatedWorker ? 'v2/' + method : method;
    const replayable = method === 'templates' || method === 'board' ||
      (method === 'inspect' && !requiresV9 && !args.review && !args.acknowledge) || (method === 'adopt' && !requiresV5 && !args.fromOrigin && !args.id);
    return new Promise((resolve, reject) => {
      if (this.#closed) { reject(disconnected()); return; }
      if (signal?.aborted) { reject(Error('视图或请求已关闭。')); return; }
      const id = ++this.#index;
      const entry = { id, method: wireMethod, args, compact, replayable, retried: false };
      const finish = error => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const connection = entry.connection;
        if (connection) {
          connection.pending.delete(id);
          if (!connection.ready && connection.pending.size === 0) connection.socket.destroy();
        }
        entry.legacy?.destroy();
        if (error) reject(error);
      };
      const cancel = error => {
        const connection = entry.connection;
        if (entry.sent && connection && !connection.socket.destroyed)
          connection.socket.write(frame({ id, cancel: true }));
        finish(error);
      };
      const abort = () => cancel(Error('视图或请求已关闭。'));
      const timer = setTimeout(() => cancel(Error('任务进程未及时响应。')), 40000);
      entry.finish = finish;
      entry.receive = response => {
        if (wireMethod !== method && response.error === '未知方法。')
          finish(Error('后台组件仍在使用旧版。请重新连接或打开本次派单的反重力应用，再重试原任务。'));
        else if (response.error) finish(Object.assign(Error(response.error), { details: response.errorDetails }));
        else {
          finish();
          resolve(compact && response.compact !== true ? conversationReceipt(method, args, response.result) : response.result);
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.#enqueue(entry);
    });
  }

  #enqueue(entry) {
    if (!this.#connection || this.#connection.socket.destroyed) {
      try { this.#connection = this.#connect(); }
      catch (error) { entry.finish(error); return; }
    }
    const connection = this.#connection;
    entry.connection = connection;
    connection.pending.set(entry.id, entry);
    if (connection.ready) this.#send(entry);
  }

  #send(entry) {
    const { id, method, args, compact } = entry;
    entry.connection.socket.write(frame({ id, method, args, ...(compact ? { compact:true } : {}) }));
    entry.sent = true;
  }

  #connect() {
    const path = this.#path();
    const socket = net.createConnection(path);
    const connection = { socket, ready: false, pending: new Map() };
    // Managed clients must match the running generation before sending any calls.
    // Standalone and legacy clients keep their existing protocol negotiation.
    const hello = this.buildId ? { method: 'releaseInfo' } : { method: 'board', args: { summaryOnly: true } };
    socket.once('connect', () => socket.write(frame({ id: 0, ...hello })));
    readFrames(socket, response => {
      if (connection.ready) {
        connection.pending.get(response.id)?.receive(response);
      } else if (this.buildId && (response.id !== 0 || response.result?.buildId !== this.buildId)) {
        socket.destroy(Error('后台组件与当前插件 buildId 不一致，请重新打开 Antigravity 以加载同一版本。'));
      } else if (response.id === 0) {
        connection.ready = true;
        for (const entry of connection.pending.values()) this.#send(entry);
      } else if (!Object.hasOwn(response, 'id')) {
        this.#connection = undefined;
        socket.destroy();
        for (const entry of connection.pending.values()) {
          connection.pending.delete(entry.id);
          entry.connection = undefined;
          this.#sendLegacy(entry, path);
        }
      }
    });
    const lost = error => {
      if (this.#connection === connection) this.#connection = undefined;
      for (const entry of connection.pending.values()) {
        connection.pending.delete(entry.id);
        // Sent mutations may already have committed. Reads can try the replacement worker once.
        if (!this.#closed && connection.ready && entry.replayable && !entry.retried) {
          entry.retried = true;
          entry.sent = false;
          this.#enqueue(entry);
        } else entry.finish(error);
      }
    };
    socket.once('error', error => lost(socketError(error)));
    socket.once('close', () => lost(disconnected()));
    return connection;
  }

  #sendLegacy(entry, path) {
    const socket = entry.legacy = net.createConnection(path);
    this.#legacySockets.add(socket);
    let replied = false;
    readFrames(socket, response => {
      replied = true;
      entry.receive(response);
    });
    socket.once('connect', () => socket.write(frame({ method: entry.method, args: entry.args,
      ...(entry.compact ? { compact:true } : {}) })));
    socket.once('error', error => entry.finish(socketError(error)));
    socket.once('close', () => {
      this.#legacySockets.delete(socket);
      if (!replied) entry.finish(disconnected());
    });
  }

  close() {
    this.#closed = true;
    this.#connection?.socket.destroy();
    for (const socket of this.#legacySockets) socket.destroy();
  }
}
