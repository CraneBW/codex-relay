// Trusted local host binding shared by terminal, stdio and HTTP transports.
// No caller-supplied origin, roots, return route or worker path.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { signContext } from './context-proof.mjs';
import { localEndpoint } from './local-endpoint.mjs';
import { WorkerClient } from './worker-client.mjs';
import { validEntryName } from './reply-route.mjs';

export const entryData = join(homedir(), '.local', 'state', 'codex-relay-cli');
export const entrySocket = localEndpoint('cli',entryData);
const entryKey = join(entrySocket,'context.key');
const endpoint = join(entrySocket,'events.sock');
const methods = new Set(['dispatch','discuss','inspect','control','templates','wait','events','health']);
const transient = new Set(['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE','ETIMEDOUT','ESHUTDOWN']);
const forbidden = ['origin','roots','hostProof','replyRoute','host','permission','sandbox','approvalPolicy',
  'delegate','delegateOrigin','entry','desktopReadOnly','adoptionProof'];

function secure(path, type) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid() || stat.mode & 0o077 || !stat[type]()) throw Error('Relay 终端后台目录或权限不匹配。');
}
function binding(cwd, client, session) {
  // Retain every existing terminal/Gemini project inbox byte for byte.
  let namespace = 'codex-relay/terminal\0' + cwd;
  if (client !== undefined || session !== undefined) {
    if (!validEntryName(client) ||
        typeof session !== 'string' || !session.trim() || session.length > 256 || /[\x00-\x1f\x7f]/.test(session))
      throw Error('请同时提供 --client（小写入口名）和 --session（固定对话 ID）。');
    namespace = JSON.stringify(['codex-relay/entry/v1',client,session,cwd]);
  }
  const key = createHash('sha256').update(namespace).digest('hex');
  return [key.slice(0,8),key.slice(8,12),'8'+key.slice(13,16),'8'+key.slice(17,20),key.slice(20,32)].join('-');
}

export function connectEntry({ cwd, client, session, allowWrite = false }) {
  if (typeof allowWrite !== 'boolean') throw Error('allowWrite 必须是布尔值。');
  cwd = realpathSync.native(cwd);
  if (!statSync(cwd).isDirectory()) throw Error('请指定本地文件夹。');
  const origin = binding(cwd,client,session), roots = [cwd];
  const transport = new WorkerClient(endpoint,undefined,{scoped:true});
  const closed = new AbortController();
  const call = async (method, fields = {}, signal) => {
    if (closed.signal.aborted) throw Error('入口已关闭。');
    if (!methods.has(method) || forbidden.some(key => fields[key] !== undefined))
      throw Error('此入口只允许操作绑定的本地项目和会话。');
    const args = { ...fields, origin, roots };
    if (method === 'dispatch' || method === 'discuss') {
      if (fields.cwd !== undefined && fields.cwd !== cwd) throw Error('工作目录已由入口绑定。');
      args.cwd = cwd;
      if (client) args.entry = client;
      if (method === 'dispatch') {
        args.mode ??= 'read';
        if (!allowWrite && (args.mode !== 'read' || args.worktree)) throw Error('此入口仅允许只读任务。');
      }
    }
    if (method === 'control' && fields.items !== undefined) throw Error('此入口仅支持单笔控制。');
    secure(entrySocket,'isDirectory'); secure(endpoint,'isSocket'); secure(entryKey,'isFile');
    args.hostProof = signContext(entryKey, origin, roots);
    if (!allowWrite && (method === 'control' || method === 'inspect' &&
        (fields.review || fields.acknowledge || fields.items !== undefined || fields.waitForUser !== undefined))) {
      const items = fields.items ?? [fields];
      if (!Array.isArray(items) || !items.length || items.length > 10) throw Error('入口批量核对上限为 10。');
      for (const {id} of items) {
        if (!id) throw Error('请提供任务 ID。');
        const task = await call('inspect',{ id, include:[] },signal);
        if (task.mode !== 'read' || task.sandbox !== 'read-only') throw Error('此入口不能控制写任务。');
      }
    }
    const wire = method === 'wait' ? 'desktopWait' : method === 'events' ? 'entryEvents' : method;
    return transport.request(wire,args,signal);
  };

  // A snapshot is acknowledged only after all its pages have been read. During
  // reconnect or a mid-page change, dedupe the part already delivered locally.
  async function* events({follow = true, signal} = {}) {
    const stop = signal ? AbortSignal.any([signal,closed.signal]) : closed.signal;
    let cursor, previous = new Set(), retry = 150;
    while (!stop.aborted) {
      try {
        let page = await call('events',{cursor},stop);
        retry = 150;
        if (page.timedOut) continue;
        const target = page.cursor, next = new Set();
        for (;;) {
          for (const task of page.tasks) {
            if (stop.aborted) return;
            const key = [task.id,task.noticeId,task.status].join('/');
            next.add(key);
            if (!previous.has(key)) { previous.add(key); yield task; }
          }
          if (page.nextOffset === null) break;
          page = await call('events',{offset:page.nextOffset},stop);
          if (page.cursor !== target) break;
        }
        if (page.cursor !== target) { cursor = undefined; continue; }
        if (!follow) return;
        cursor = target;
        previous = next;
      } catch (error) {
        if (stop.aborted) return;
        if (!follow || !transient.has(error.code)) throw error;
        try { await delay(retry,undefined,{signal:stop}); }
        catch (error) { if (stop.aborted) return; throw error; }
        retry = Math.min(4000,retry*2);
      }
    }
  }
  return { call, events, close() { closed.abort(); transport.close(); } };
}
