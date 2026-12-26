import net from 'node:net';
import { checkRouteReady, checkUpgrade } from '../../src/context.mjs';
import { entryEvents } from '../../src/entry-events.mjs';
import { runningStates } from '../../src/task-contract.mjs';
import { decodeMethod } from '../../src/protocol.mjs';
import { listTemplates } from '../../src/templates.mjs';
import { conversationReceipt, deliveryReceipt } from '../../src/receipts.mjs';

export function createRpcServer({ supervisor, store, notices, runtime, sockets, desktopRoute, terminal }) {
  let mutations = 0;
  const mutating = new Set(['dispatch','discuss','control','adopt']);
  return net.createServer(socket => {
    sockets.add(socket); socket.setEncoding('utf8');
    const active = new Map();
    let mode, input = '';
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      for (const controller of active.values()) controller?.abort();
      if (supervisor.upgrading === socket) {
        supervisor.upgrading = null;
        if (!supervisor.closing) supervisor.schedule();
      }
    });
    async function respond({ id, method: wireMethod, args = {}, compact }, legacy) {
      const method = decodeMethod(wireMethod);
      const controller = (method === 'board' && args?.revision || method === 'desktopWait' || method === 'entryEvents') ? new AbortController() : null;
      active.set(id, controller);
      let response;
      const mutation = mutating.has(method);
      if (mutation) mutations++;
      try {
        let result;
        if (supervisor.closing) throw Object.assign(Error('Relay 后台正在关闭，进度已保存。'),{ code:'ESHUTDOWN' });
        if (supervisor.upgrading && mutation) throw Error('Relay 正在切换后台，请稍后用原请求重试。');
        if (method === 'health') result = store.hub
          ? { ...runtime, scheduler:{ ...store.hub.summary(), workerLimit:store.maxConcurrent } } : runtime;
        else if (method === 'prepareUpgrade') {
          // A dedicated installer connection pauses admission, never a running
          // task. Losing the connection automatically releases the pause.
          if (legacy || !checkUpgrade(args,runtime.buildId)) throw Error('后台切换请求未通过校验。');
          if (supervisor.upgrading) throw Error('另一安装进程正在切换后台。');
          if (mutations || supervisor.runs.size || supervisor.acceptances.size ||
              store.schedulingTasks().some(t => runningStates.includes(t.status)))
            throw Error('仍有活动任务或合并，已保留原后台。请等待完成后重试。');
          supervisor.upgrading = socket;
          result = { paused:true, buildId:runtime.buildId };
        }
        else if (method === 'routeReady' && !desktopRoute && !terminal) {
          if (!checkRouteReady(args)) throw Error('回传地址未通过校验。');
          result = { rescheduled:notices.routeReady(args.replyRoute) };
        }
        else if (method === 'releaseInfo') result = { buildId: runtime.buildId, version: runtime.version };
        else if (method === 'dispatch') result = await supervisor.dispatch(args);
        else if (method === 'discuss') result = await supervisor.dispatch(args, true);
        else if (method === 'control') result = await supervisor.control(args);
        else if (method === 'adopt') result = await supervisor.adopt(args);
        else if (method === 'inspect') result = supervisor.inspect(args);
        else if (method === 'handoffStop' && !desktopRoute) result = notices.onStop(args);
        else if (method === 'desktopInbox' && desktopRoute) result = notices.desktopInbox(args);
        else if (method === 'entryEvents' && terminal) result = await entryEvents(store,args,controller.signal);
        else if (method === 'desktopWait' && (desktopRoute || terminal)) {
          const progress = terminal && typeof args.progressAfter === 'string';
          const deadline = AbortSignal.timeout(18000);
          const signal = AbortSignal.any([controller.signal, deadline]);
          for (;;) {
            result = supervisor.inspect({ ...args, include:[] });
            if (signal.aborted || !['queued','starting','running','stopping'].includes(result.status)) break;
            if (progress && args.progressAfter !== result.updated) break;
            await store.waitTask(args.id, signal, progress);
          }
        }
        else if (method === 'templates') result = { templates: listTemplates() };
        else if (method === 'board') {
          if (controller) await store.wait(args.revision, controller.signal);
          if (controller?.signal.aborted) return;
          result = store.board(args);
        } else throw Error('未知方法。');
        result = deliveryReceipt(method, args, result);
        const receipt = compact === true ? conversationReceipt(method, args, result) : result;
        response = receipt === result ? { result } : { result:receipt, compact:true };
      } catch (e) {
        response = { error:e.message, errorDetails:e.details };
        if (e.code === 'ESHUTDOWN') response.errorCode = e.code;
      }
      finally { active.delete(id); if (mutation) mutations--; }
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
}
