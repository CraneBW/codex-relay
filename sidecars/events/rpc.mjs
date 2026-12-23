import net from 'node:net';
import { listTemplates } from '../../src/templates.mjs';
import { conversationReceipt, deliveryReceipt } from '../../src/receipts.mjs';

export function createRpcServer({ supervisor, store, notices, runtime, sockets, desktopRoute, terminal }) {
  return net.createServer(socket => {
    sockets.add(socket); socket.setEncoding('utf8');
    const active = new Map();
    let mode, input = '';
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      for (const controller of active.values()) controller?.abort();
    });
    async function respond({ id, method: wireMethod, args = {}, compact }, legacy) {
      const method = typeof wireMethod === 'string' ? wireMethod.replace(/^v(?:[2-9]|1[0-3])\//, '') : wireMethod;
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
        else if (method === 'desktopInbox' && desktopRoute) result = notices.desktopInbox(args);
        else if (method === 'desktopWait' && (desktopRoute || terminal)) {
          const deadline = AbortSignal.timeout(18000);
          const signal = AbortSignal.any([controller.signal, deadline]);
          for (;;) {
            result = supervisor.inspect({ ...args, include:[] });
            if (signal.aborted || !['queued','starting','running','stopping'].includes(result.status)) break;
            await store.waitTask(args.id, signal);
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
}
