import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { boardFields } from './tool-specs.mjs';

const boardArgs = z.strictObject(boardFields);
const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data:; base-uri 'none'; form-action 'none'";

export function mountDshBoard(ctx, runtime, root) {
  let html;
  // The owner of the DSH profile sees the same read-only dashboard as in Antigravity.
  ctx.connection.fetch.register({
    path:'/api/codex-relay/board',
    methods:['POST'],
    requestBody:'buffered',
    async fetch(request) {
      try {
        const { endpoint, payload } = z.strictObject({
          endpoint:z.enum(['page','board']), payload:z.unknown(),
        }).parse(await request.json());
        if (endpoint === 'page') {
          html ??= readFileSync(join(root, 'dist', 'board.html'), 'utf8')
            .replace('<html ', '<html data-relay-host="dsh" ')
            .replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="' + policy + '">');
          return Response.json({ ok:true, value:html });
        }
        const args = boardArgs.parse(payload);
        await runtime.ready;
        request.signal.throwIfAborted();
        const view = await runtime.client.request('board', args, request.signal);
        return Response.json({ ok:true, value:view });
      } catch (error) {
        return Response.json({ ok:false, error:{ message:error.message } });
      }
    },
  });
}
