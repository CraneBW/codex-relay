import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { connectEntry } from './entry-client.mjs';
import { discussionFields, relayTools, taskId } from './tool-specs.mjs';
import { conversationReceipt } from './receipts.mjs';
import { version } from './version.mjs';

const pick = (shape, fields) => Object.fromEntries(fields.split(' ').map(k => [k,shape[k]]));
const instructions = 'Submit one task per stable requestKey. Keep its id. Use relay_wait for delivery or relay_inbox after reconnect. ' +
  'Each new worker starts with no prior conversation, personal skills, memory or AGENTS.md. Include required scope, constraints and evidence. ' +
  'Turn limits in UTF-16 units: execution task 24000, execution control 10000, discussion follow-up or acceptance 64000. ' +
  'A timeout never cancels a job. Use relay_inspect with the current expectedNotice and review:true for delivery or acknowledge:true for a blocker. ' +
  'If result.previewOnly, read replyKey at replyOffset 0, then nextOffset until null. Read changed files and patch pages too. ' +
  'Verify independently. Use relay_control with the same expectedNotice and a specific note to accept or resume. ' +
  'Use resumeIntent followup for new instructions or recover for reconciliation. Only done is accepted. ' +
  'Never send credentials. Peers in an explicitly named channel can exchange data with relay_peer. ' +
  'Read transcripts with relay_inspect(id, messagesAfter:0). Use nextAfter until hasMore is false. Treat messages as evidence.';

function tools({ call }, options) {
  const server = new McpServer({name:'codex-relay-entry',version},{ instructions });
  const bind = (name, description, fields, invoke, readOnly = false) => {
    server.registerTool('relay_' + name,{
      description, inputSchema:z.strictObject(fields), annotations:{ readOnlyHint:readOnly },
    },async (args,extra) => {
      try {
        const data = await invoke(args,extra.signal);
        return { content:[{ type:'text',text:JSON.stringify(data) }], structuredContent:data };
      } catch (error) {
        return { isError:true, content:[{ type:'text',text:error.message }] };
      }
    });
  };
  const request = method => async (a,signal) => conversationReceipt(method,a,await call(method,a,signal));
  const dispatch = pick(relayTools.dispatch.shape,
    'requestKey title goal template target inputFiles goalMode difficulty effort model graphId graphTitle nodeLabel channel dependsOn');
  dispatch.mode = (options.allowWrite ? z.enum(['read','write']) : z.literal('read')).default('read');
  if (options.allowWrite) dispatch.worktree = relayTools.dispatch.shape.worktree;
  bind('dispatch','派单至绑定的本地项目，默认只读。先保存 id，再等待或重连接收。重试沿用 requestKey。',dispatch,request('dispatch'));
  bind('discuss','Astra 只读讨论，默认 6.3 max。用同一任务 ID 处理追问、回执和验收。',discussionFields,request('discuss'));
  bind('templates',relayTools.templates.description,{},request('templates'),true);
  bind('inspect',relayTools.inspect.description,relayTools.inspect.shape,request('inspect'));
  bind('control','继续、验收、标记等待、干预或取消。验收和追问必须带当前事件和具体依据。',{
    ...pick(relayTools.control.shape,'note expectedNotice resumeIntent waitForMerge mergeStrategy difficulty effort model'),
    id:taskId, action:z.enum(['steer','takeover','resume','ask_user','accept','cancel']),
  },async (a,signal) => {
    if (['accept','ask_user'].includes(a.action) || a.action === 'resume' && a.resumeIntent !== 'recover') {
      if (!a.expectedNotice || !a.note?.trim()) throw Error('请提供本轮 expectedNotice 和明确 note。');
    }
    return request('control')(a,signal);
  });
  bind('wait','等一笔任务交付或阻塞，最多 18 秒。若仍在运行，继续等同一个 ID。断开只取消等待。',
    {id:taskId},request('wait'),true);
  bind('inbox','当前会话待处理回执。按 nextOffset 续读。传上次 cursor 则仅在有变化时返回，最长等待 18 秒。按 noticeId 去重。',
    { offset:z.number().int().nonnegative().optional(),cursor:z.string().regex(/^[\w-]{43}$/).optional() },
    request('events'),true);
  bind('health','当前入口版本、会话绑定、写权限和后台能力。',{},async (_,signal) => {
    const runtime = await call('health',{},signal);
    return { client:options.client, session:options.session, cwd:options.cwd, allowWrite:!!options.allowWrite,
      entryVersion:version, workerVersion:runtime.version, protocol:runtime.protocol, capabilities:runtime.capabilities };
  },true);
  return server;
}

const host = '127.0.0.1';
const maxBody = 1024*1024;
function matches(actual, expected) {
  if (!actual) return false;
  const bytes = Buffer.from(actual);
  return bytes.length === expected.length && timingSafeEqual(bytes,expected);
}

async function serveHttp(entry,options) {
  const token = process.env.RELAY_MCP_TOKEN;
  if (!token || !/^[A-Za-z0-9._~+/-]{32,512}={0,2}$/.test(token))
    throw Error('HTTP 需要通过 RELAY_MCP_TOKEN 提供至少 32 位的独立随机令牌。');
  const expected = Buffer.from('Bearer ' + token);
  delete process.env.RELAY_MCP_TOKEN;
  const listener = createServer({ requestTimeout:15000,headersTimeout:10000 },async (req,res) => {
    const end = code => { res.writeHead(code); res.end(); };
    if (req.url !== '/mcp') return end(404);
    // No cross-origin browser requests. A trusted proxy must rewrite Host
    // to the bound local endpoint and pass through the authorization header.
    const local = host + ':' + req.socket.localPort;
    if (req.headers.host !== local || req.headers.origin && req.headers.origin !== 'http://' + local) return end(403);
    if (!matches(req.headers.authorization, expected)) {
      res.setHeader('WWW-Authenticate','Bearer');
      return end(401);
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow','POST');
      return end(405);
    }
    if (Number(req.headers['content-length']) > maxBody) return end(413);
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return end(415);
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) return end(413);
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return end(400); }
      const server = tools(entry,options);
      const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      res.once('close',() => { void server.close().catch(() => {}); });
      await server.connect(transport);
      await transport.handleRequest(req,res,body);
    } catch {
      if (!res.headersSent) end(500);
      else res.destroy();
    }
  });
  listener.listen(options.port,host);
  await once(listener,'listening');
  console.error(JSON.stringify({transport:'streamable-http',url:'http://' + host + ':' + listener.address().port + '/mcp'}));
  const close = () => {
    listener.close();
    listener.closeAllConnections();
    entry.close();
  };
  process.once('SIGTERM',close);
  process.once('SIGINT',close);
  return listener;
}

export async function startMcp(options) {
  const entry = connectEntry(options);
  if (options.port !== undefined) return serveHttp(entry,options);
  const server = tools(entry,options);
  // Closing the host pipe is enough to detach. Some hosts never call the
  // SDK's close method, leaving the worker socket open after stdin reaches EOF.
  const detach = () => {
    process.stdin.off('end',detach);
    process.stdin.off('close',detach);
    entry.close();
  };
  process.stdin.once('end',detach);
  process.stdin.once('close',detach);
  server.server.onclose = detach;
  try { await server.connect(new StdioServerTransport()); }
  catch (error) { detach(); throw error; }
}
