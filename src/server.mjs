import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { resolveSocketPath } from './paths.mjs';
import { graph, execution, taskId, notification, boardFields, relayTools } from './tool-specs.mjs';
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
  origin: z.string().optional().describe('由反重力钩子写入当前对话 ID。'),
  roots: z.array(z.string()).max(100).optional().describe('由反重力钩子写入挂载的目录。'),
  hostProof: z.string().optional().describe('由宿主钩子填写，调用方省略。'),
  replyRoute: z.string().regex(replyRoutePattern).optional().describe('由宿主钩子填写回传后台，调用方省略。'),
};
const appOnly = { ui: { visibility: ['app'] } };
const modelOnly = { ui: { visibility: ['model'] } };

const worker = new WorkerClient(resolveSocketPath, dirname(serverDir));
const serverReplyRoute = currentReplyRoute();
const desktop = isDesktopReplyRoute(serverReplyRoute);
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
      if (method === 'dispatch' && (args.mode !== 'read' || args.host && args.host !== 'local'))
        throw Error('当前处于规划模式，只能派本机只读任务。');
      if (method === 'control') throw Error('当前处于规划模式，可查看任务。');
    }
  }
  return worker.request(method, addReplyRoute(args), signal);
}
function register(name, description, shape, method) {
  server.registerTool(name, { description, inputSchema: shape, _meta: modelOnly }, async (a, extra) => {
    try { return result(await callWorker(method, a, extra.signal)); } catch (e) { return failure(e); }
  });
}
function registerShared(method) {
  const { description, shape } = relayTools[method];
  const fields = { ...shape };
  if (desktop) for (const field of ['permission','sandbox','approvalPolicy','delegate']) delete fields[field];
  register('relay_' + method, description, method === 'templates' ? fields : {
    ...fields, ...context, ...(desktop ? { desktopReadOnly:z.boolean().optional() } : {}),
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
if (!desktop) register('relay_discuss', '邀请 Astra Max 讨论实验、结果或方案。在只读工作目录中核对材料，返回结论、证据与分歧，唤醒当前控制讨论的对话。', {
  requestKey:z.string().trim().min(1).max(140), title:z.string().trim().min(1).max(160),
  question:z.string().trim().min(1).max(6000), position:z.string().trim().min(1).max(7000).describe('对当前问题的初步判断或疑点。'),
  materials:z.string().max(10000).optional().describe('相关文件路径、已运行的结果或约束。'),
  delegate:z.enum(['subagent']).optional().describe('待直系子代理 claim 后启动首轮。与 delegateOrigin 互斥。'),
  delegateOrigin:taskId.optional().describe('直接绑定已知的直系子代理对话 ID，通过谱系校验后启动。与 delegate 互斥。'),
  worktree:z.boolean().optional().describe('讨论为只读。传 true 会拒绝。'),
  ...execution, ...graph, ...notification, ...context,
}, 'discuss');
registerShared('inspect');
registerShared('control');
if (!desktop) register('relay_adopt', '原对话负责派单。用户在新对话明确说「查看之前派出去的任务」时，传 scope: conversation 接管同一项目原会话中所有未结束的任务。多个候选时让用户按返回的 sourceTitle 点名，再带该标题调用。已结束的任务列为历史。无参数是只读查找。传 id 接管一张明确指定的任务。', {
  id: taskId.optional().describe('用户明确指定要接管的单笔任务 UUID。省略时只读列出候选会话。'),
  fromOrigin: taskId.optional().describe('与 id 一起提供时，核对任务当前所属对话。'),
  scope: z.literal('conversation').optional().describe('按原会话整批接管。仅当用户明确要求查看旧会话之前派出的任务或选择候选时填写。'),
  sourceTitle: z.string().trim().min(1).max(260).optional().describe('scope 为 conversation 时使用。多个候选由用户点名后填写返回的完整标题。首次调用省略。'),
  includeRemote: z.boolean().optional().describe('只读查找或接管单张任务时筛选远端 SSH 任务。'),
  adoptionProof: z.string().optional().describe('由宿主钩子填写，调用方省略。'),
  ...context,
}, 'adopt');

if (desktop) register('relay_wait', '等待本对话的指定任务至多 18 秒。结束或阻塞时返回状态与当前通知 ID。', {
  id:taskId, ...context, desktopReadOnly:z.boolean().optional(),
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
