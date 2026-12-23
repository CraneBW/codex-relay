import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { resolveSocketPath } from './paths.mjs';
import { graph, execution, taskId, notification, boardFields, relayTools } from './tool-specs.mjs';
import { discussionEfforts, discussionModels } from './models.mjs';
import { version } from './version.mjs';
import { WorkerClient } from './worker-client.mjs';
import { diagnoseRuntime, installedBuild, probeWorker, runningRuntime } from './runtime-health.mjs';
import { checkContext, sign } from './context.mjs';
import { currentReplyRoute, isDesktopReplyRoute, replyRoutePattern } from './reply-route.mjs';

// The entry point lives one directory below the plugin root for both src/server.mjs and dist/server.cjs.
const serverDir = typeof __dirname === 'string' ? __dirname : dirname(realpathSync(process.argv[1]));
const root = dirname(dirname(process.argv[1]));
const mcpRuntime = { ...runningRuntime(dirname(serverDir), 'mcp'), mcpProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS };
const server = new McpServer({ name: 'codex-relay', version });
const uri = 'ui://codex-relay/board.html';
// Pin lazy resource reads to the generation that started this MCP process.
const panelPath = join(serverDir, 'board.html');
let panelHtml;
const context = {
  origin: z.string().optional(),
  roots: z.array(z.string()).max(100).optional(),
  hostProof: z.string().optional().describe('身份和回传字段由宿主填写。'),
  replyRoute: z.string().regex(replyRoutePattern).optional(),
};
const appOnly = { ui: { visibility: ['app'] } };
const modelOnly = { ui: { visibility: ['model'] } };

const worker = new WorkerClient(resolveSocketPath, dirname(serverDir));
const serverReplyRoute = currentReplyRoute();
const desktop = isDesktopReplyRoute(serverReplyRoute);
const desktopContext = desktop ? { desktopReadOnly:z.boolean().optional() } : {};
const conversation = desktop || process.env.CODEX_RELAY_CONVERSATION_RECEIPTS === '1';
function addReplyRoute(args) {
  // Some host sandbox versions hide process ancestry from hooks. The MCP server is started by the language server.
  if (!serverReplyRoute || args.replyRoute || !checkContext(args)) return args;
  return { ...args, replyRoute:serverReplyRoute, hostProof:sign(args.origin, args.roots, serverReplyRoute) };
}
const result = (data, text) => ({ content: [{ type: 'text', text: text || JSON.stringify(data) }], structuredContent: data });
const failure = error => ({ isError: true, content: [{ type: 'text', text: error.message }],
  ...(error.details ? { structuredContent: error.details } : {}) });
async function callWorker(method, args, signal) {
  if (desktop && method !== 'templates') {
    if (args.replyRoute !== serverReplyRoute || !checkContext(args))
      throw Error('Codex 桌面派单需要已启用的 Relay PreToolUse 钩子。请从本地 Codex 对话发起。');
    if (args.desktopReadOnly) {
      if ((method === 'dispatch' && args.mode !== 'read') ||
          (method === 'dispatch' || method === 'discuss') && args.host && args.host !== 'local')
        throw Error('当前处于规划模式，只能派本机只读任务。');
      if (method === 'control') throw Error('当前处于规划模式，可查看任务。');
    }
  }
  return worker.request(method, addReplyRoute(args), signal, { compact:conversation });
}
function register(name, description, shape, method) {
  server.registerTool(name, { description, inputSchema: shape, _meta: modelOnly }, async (a, extra) => {
    try { return result(await callWorker(method, a, extra.signal)); } catch (e) { return failure(e); }
  });
}
function registerShared(method) {
  let { description, shape } = relayTools[method];
  const fields = { ...shape };
  if (desktop) for (const field of ['permission','sandbox','approvalPolicy','delegate']) delete fields[field];
  if (desktop && method === 'control') {
    fields.action = fields.action.exclude(['claim','handover']);
    description = '桌面端由主对话处理。验收先审核再带同一事件和依据。规划模式仅能查看结果，不能控制任务。核对原轮用 recover，追加要求用 followup 和非空 note。';
  }
  if (desktop && method === 'dispatch')
    description = '派任务给 Codex。现有工作树用 cwd 并省略 worktree，允许已挂载项目及其在 Codex 工作树目录登记的 Git 副本。规划模式限本机，含模板也须显式 mode=read。用 relay_wait 等待或由已接入唤醒的桌面接收通知。';
  register('relay_' + method, description, method === 'templates' ? fields : {
    ...fields, ...context, ...desktopContext,
  }, method);
}
server.registerTool('relay_health', { description: '只读检查当前宿主 MCP、后台组件和磁盘安装的构建、协议与能力。', inputSchema: {},
  annotations: { readOnlyHint: true }, _meta: modelOnly }, async (_, extra) => {
  const installed = installedBuild(root);
  const worker = diagnoseRuntime('worker', installed, await probeWorker(resolveSocketPath(), extra.signal));
  return result({ observedAt: new Date().toISOString(), installed, mcp: diagnoseRuntime('mcp', installed, { runtime: mcpRuntime }), worker });
});
registerShared('dispatch');
registerShared('templates');
register('relay_discuss', '请 Astra 只读讨论，默认 6.3 / max。结论、证据与分歧回到负责对话。', {
  requestKey:z.string().trim().min(1).max(140), title:z.string().trim().min(1).max(160),
  question:z.string().trim().min(1).max(6000), position:z.string().trim().min(1).max(7000).describe('当前判断或疑点。'),
  materials:z.string().max(10000).optional().describe('证据、路径和约束。'),
  model:z.enum(discussionModels).optional().describe('默认 gpt-6.3-astra。'),
  effort:z.enum(discussionEfforts).default('max').describe('优先 max。持续模式用 persistent。ultra 和 persistent 仅限 Astra 6.3。'),
  ...(desktop ? {} : {
    delegate:z.enum(['subagent']).optional().describe('等直系子代理 claim。与 delegateOrigin 互斥。'),
    delegateOrigin:taskId.optional().describe('已就绪的直系子代理对话 ID。与 delegate 互斥。'),
    worktree:z.boolean().optional().describe('只读讨论须省略或为 false。'),
  }),
  ...execution, ...graph, ...notification, ...context, ...desktopContext,
}, 'discuss');
registerShared('inspect');
registerShared('control');
if (!desktop) register('relay_adopt', '用户明确说「查看之前派出去的任务」或要求接手时使用。新对话接收后续结果。无参数只查候选。', {
  id: taskId.optional().describe('用户点名的单笔任务。'),
  fromOrigin: taskId.optional().describe('与 id 一起校对当前所属对话。'),
  scope: z.literal('conversation').optional().describe('接管同项目原对话的全部未结束任务。'),
  sourceTitle: z.string().trim().min(1).max(260).optional().describe('接管会话时填用户选定的候选完整标题。首次省略。'),
  includeRemote: z.boolean().optional().describe('单笔接管或只读查找时筛选 SSH 任务。'),
  adoptionProof: z.string().optional().describe('宿主签发。'),
  ...context,
}, 'adopt');

if (desktop) register('relay_wait', '等待本对话的指定任务至多 18 秒。结束或阻塞时返回状态与当前通知 ID。仍在运行可继续等。带 expectedNotice，review 用 review: true，blocked 用 acknowledge: true。', {
  id:taskId, ...context, ...desktopContext,
}, 'desktopWait');

server.registerResource('Codex 任务面板', uri, { mimeType: 'text/html;profile=mcp-app', _meta: { ui: { prefersBorder: false } } },
  async () => ({ contents: [{ uri, mimeType: 'text/html;profile=mcp-app',
    text: panelHtml ??= desktop ? readFileSync(panelPath, 'utf8').replace('<html ', '<html data-relay-host="codex-desktop" ') : readFileSync(panelPath, 'utf8'), _meta: { ui: { prefersBorder: false } } }] }));
server.registerTool('relay_board', { title: 'Codex 任务', description: desktop ? '打开 Codex 桌面所派任务的只读面板。' : '打开反重力所派 Codex 任务的只读侧面板。', inputSchema: {},
  _meta: { ui: { resourceUri: uri }, 'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Codex 任务' }] } },
}, async (_, extra) => {
  try { const { total } = await worker.request('board', { summaryOnly:true, includeGraphs:false, limit:1 }, extra.signal); return result({ total }, '任务面板，共 ' + total + ' 项。'); }
  catch (e) { return result({ offline: e.message }, e.message); }
});
server.registerTool('relay_board_changes', { description: '面板读取或等待任务状态变化。', _meta: appOnly, annotations:{ readOnlyHint:true },
  inputSchema: boardFields,
}, async (args, extra) => {
  try { return result(await worker.request('board', args, extra.signal), '任务视图已更新。'); } catch (e) { return failure(e); }
});
process.stdin.once('end', () => worker.close());
server.server.onclose = () => worker.close();
server.connect(new StdioServerTransport()).catch(e => { console.error(e.message); process.exitCode = 1; });
