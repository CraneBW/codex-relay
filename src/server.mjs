import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { resolveSocketPath } from './paths.mjs';
import { approvalPolicies, codingModels, difficulties, efforts, permissions, sandboxModes } from './models.mjs';
import { builtinTemplateIds } from './templates.mjs';
import { version } from './version.mjs';
import { WorkerClient } from './worker-client.mjs';
import { diagnoseRuntime, installedBuild, probeWorker, runningRuntime } from './runtime-health.mjs';
import { checkContext, sign } from './context.mjs';
import { currentReplyRoute } from './reply-route.mjs';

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
  replyRoute: z.string().regex(/^[ds]-[a-f0-9]{8}$/).optional().describe('由宿主钩子填写回传后台，调用方省略。'),
};
const graph = {
  graphId: z.string().trim().min(1).max(140).optional().describe('同一反重力对话内的任务群标识。'),
  graphTitle: z.string().trim().min(1).max(160).optional().describe('任务群在面板上的标题。'),
  nodeLabel: z.string().trim().min(1).max(80).optional().describe('依赖图节点短名，默认使用任务标题。'),
  dependsOn: z.array(z.string().trim().min(1).max(140)).max(24).optional().describe('同一对话内已有上游任务的 UUID 或 requestKey。全部验收后启动。'),
};
const execution = {
  host: z.string().trim().min(1).max(140).optional().describe('执行机的 SSH 主机别名或 user@host。省略或使用 local 表示本机。'),
  cwd: z.string().max(4096).optional().describe('执行机上的绝对工作目录。SSH 派单必须提供，本机可从当前项目推断。'),
};
const taskId = z.string().uuid();
const notifyGroup = z.string().trim().min(1).max(140).nullable().optional();
const notification = {
  notifyGroup: notifyGroup.describe('需要集中回传的任务填相同组名，合并届时已就绪的结果。省略或传 null 时按单独立回传和验收。'),
};
const discussionWindow = {
  discussionLimit: z.number().int().min(1).max(100).optional()
    .describe('任务详情的发言条数，默认 8，最多 100；每页按发言先后顺序返回。'),
  discussionOffset: z.number().int().nonnegative().optional()
    .describe('从最新发言向前跳过的条数，默认 0。discussionTruncated 表示本页前还有更早发言。discussionConclusion 单独返回已结束讨论的结论及作者，各页相同。'),
};
const appOnly = { ui: { visibility: ['app'] } };
const modelOnly = { ui: { visibility: ['model'] } };
const codingRoutes = 'simple 为 Luna/low（简单修改），browser 为 Terra/medium（实际点击、填表或截图验收，纯前端开发按难度选择），standard 为 Sol/high（常规开发和调试，默认），hard 为 Sol/xhigh，exceptional 为 Sol/max。';
const effortLimit = 'Terra 可用 ultra，Luna、Sol 和 Astra 最高 max。';
const permissionPresets = 'default 按 mode 选择沙盒并按需审批，auto 保留同样的沙盒并免审批，full 为完全开放权限（danger-full-access + never）。mode 为 read 时仅可使用 read-only 沙盒，禁止 full。';
const sessionPermissions = {
  permission: z.enum(permissions).optional().describe(permissionPresets + ' 仅在用户授权范围内启用 auto 或 full。'),
  sandbox: z.enum(sandboxModes).optional().describe('独立覆盖预设沙盒。read-only 为只读，workspace-write 允许工作区写入，danger-full-access 移除 Codex 沙盒限制。'),
  approvalPolicy: z.enum(approvalPolicies).optional().describe('独立覆盖预设审批策略。on-request 按需审批，untrusted 对非可信命令请求审批，never 禁止发起审批且保留所选沙盒。'),
};
const timeouts = {
  idleTimeoutMs: z.number().int().nonnegative().optional().describe('RPC 无活动超时，单位毫秒。0 关闭，省略时沿用上轮或使用 worker 默认值。'),
  commandTimeoutMs: z.number().int().nonnegative().optional().describe('单条运行中命令无输出或状态更新的超时，单位毫秒。0 关闭，省略时沿用上轮或使用 worker 默认值。'),
  timeoutMs: z.number().int().min(1).optional().describe('单轮总执行时长上限，单位毫秒。续跑省略时沿用上轮，首次派单省略时不限。'),
};

const worker = new WorkerClient(resolveSocketPath, dirname(serverDir));
const serverReplyRoute = currentReplyRoute();
function addReplyRoute(args) {
  // Some host sandbox versions hide process ancestry from hooks. The MCP server is started by the language server.
  if (!serverReplyRoute || args.replyRoute || !checkContext(args)) return args;
  return { ...args, replyRoute:serverReplyRoute, hostProof:sign(args.origin, args.roots, serverReplyRoute) };
}
const result = (data, text) => ({ content: [{ type: 'text', text: text || JSON.stringify(data) }], structuredContent: data });
const failure = error => ({ isError: true, content: [{ type: 'text', text: error.message }],
  ...(error.details ? { structuredContent: error.details } : {}) });
function register(name, description, shape, method) {
  server.registerTool(name, { description, inputSchema: shape, _meta: modelOnly }, async (a, extra) => {
    try { return result(await worker.request(method, addReplyRoute(a), extra.signal)); } catch (e) { return failure(e); }
  });
}
server.registerTool('relay_health', { description: '只读检查当前宿主 MCP、后台组件和磁盘安装的构建、协议与能力。', inputSchema: {},
  annotations: { readOnlyHint: true }, _meta: modelOnly }, async (_, extra) => {
  const installed = installedBuild(root);
  const worker = diagnoseRuntime('worker', installed, await probeWorker(resolveSocketPath(), extra.signal));
  return result({ observedAt: new Date().toISOString(), installed, mcp: diagnoseRuntime('mcp', installed, { runtime: mcpRuntime }), worker });
});
register('relay_dispatch', '将实现、修复或测试交给 Codex。常见任务直接传 template（' + builtinTemplateIds + '），可用 relay_templates 查询全部预设。' + codingRoutes + ' 可独立覆盖 model 和 effort，省略的参数按难度取默认值。会话权限省略时使用 default。' + permissionPresets + ' 立即返回任务 ID，完成或阻塞会唤醒原对话。收到回执后结束本轮，不调用状态工具等待。', {
  requestKey: z.string().trim().min(1).max(140).describe('本对话内唯一且可重试的任务标识；重试用原值。'),
  template: z.string().trim().min(1).max(160).optional().describe('预设 ID、名称或别名。提供时可省略 title 和 goal。'),
  title: z.string().trim().min(1).max(160).optional().describe('普通派单必填。模板派单可覆盖默认标题。'),
  goal: z.string().trim().min(1).max(24000).optional().describe('普通派单必填。模板派单中作为追加说明。'),
  target: z.string().trim().min(1).max(4096).optional().describe('模板任务范围，例如文件、模块、测试或待审查的变更。'),
  ...execution, mode: z.enum(['read','write']).optional().describe('read 默认只读沙盒，write 默认工作区写入沙盒并参与写锁。普通派单默认 write。'),
  worktree: z.boolean().optional().describe('用于本机 write 任务。以 Git 当前 HEAD 建立独立副本，验收时合入原仓库。'),
  difficulty: z.enum(difficulties).optional().describe(codingRoutes),
  model: z.enum(codingModels).optional().describe('独立指定编码模型。高难度或复杂任务可显式指定 gpt-6.2-astra（Astra Max）。省略时使用难度对应的默认模型。'),
  effort: z.enum(efforts).optional().describe('独立指定思考等级。省略时使用难度对应的默认等级。' + effortLimit), ...sessionPermissions, ...timeouts, ...graph, ...notification, ...context,
}, 'dispatch');
register('relay_templates', '列出可用于 relay_dispatch 的内置和自定义任务模板，包含 ID、默认派单参数和可复制的派单短句。', {}, 'templates');
register('relay_discuss', '邀请 Astra Max 讨论实验、结果或方案。在只读工作目录中核对材料，返回结论、证据与分歧，唤醒当前控制讨论的对话。', {
  requestKey:z.string().trim().min(1).max(140), title:z.string().trim().min(1).max(160),
  question:z.string().trim().min(1).max(6000), position:z.string().trim().min(1).max(7000).describe('对当前问题的初步判断或疑点。'),
  materials:z.string().max(10000).optional().describe('相关文件路径、已运行的结果或约束。'),
  delegate:z.enum(['subagent']).optional().describe('待直系子代理 claim 后启动首轮。与 delegateOrigin 互斥。'),
  delegateOrigin:taskId.optional().describe('直接绑定已知的直系子代理对话 ID，通过谱系校验后启动。与 delegate 互斥。'),
  worktree:z.boolean().optional().describe('讨论为只读。传 true 会拒绝。'),
  ...execution, ...graph, ...notification, ...context,
}, 'discuss');
register('relay_inspect', '读取本对话派发或当前委托给本对话的任务。省略 id 查看列表，指定 id 查看结果、证据与活动。按事件或用户请求查询。', {
  id:taskId.optional(), offset:z.number().int().nonnegative().optional(),
  review:z.boolean().optional().describe('由当前负责的主对话开始核对。编码任务使用 true 和当前事件 expectedNotice 开始逐项验收，Astra 讨论交回后使用 true 开始审核。'),
  waitForUser:z.boolean().optional().describe('用户指定亲自验收时，与 review: true 和当前 expectedNotice 一起传 true 暂停催办。传 false 恢复主对话审核。'),
  acknowledge:z.boolean().optional().describe('负责的对话开始处理阻塞或子代理讨论回报时使用 true，并提供该任务当前的 expectedNotice。'),
  expectedNotice:taskId.optional().describe('从通知进入时可填写当前事件 ID。'), ...discussionWindow, ...context,
}, 'inspect');
register('relay_control', 'steer 追加指令，takeover 等 Codex 停止后交出工作区，resume 在原主机的原会话续跑（含已验收任务），ask_user 标记等待用户，accept 在实际核对后验收并放行下游。编码任务先逐项调用 relay_inspect 的 review，再带同一 expectedNotice 和核对依据，cancel 取消。讨论任务的直系子代理可 claim、resume、handover。交接填写结论、证据与剩余分歧。主对话审核开始后用 accept 写定论，或用 resume 提交具体追问。讨论的 accept 或 cancel 由主对话负责。编码续跑可独立覆盖 model 和 effort。给出 difficulty 时，省略的参数按新难度取默认值，否则沿用上一轮对应值。权限参数仅用于 resume。给出 permission 时，省略的权限项按预设取值，否则逐项沿用上轮。' + permissionPresets + ' 讨论续跑固定 Astra/max、read-only、on-request。', {
  id: taskId, action: z.enum(['steer','takeover','resume','ask_user','accept','cancel','claim','handover']),
  resumeIntent: z.enum(['recover','followup']).optional().describe('用于 resume。连接中断后用 recover 核对原轮次；有明确的新指令时用 followup，核对原轮次后在同一会话执行 note 一次。省略时，连接中断按原轮次恢复，正常续跑按追加指令处理。'),
  cascade: z.boolean().optional().describe('用于 cancel。为 true 时一并取消同一对话内仍在排队的直接和间接下游。默认 false。'),
  waitForMerge: z.boolean().optional().describe('仅用于工作树的合并验收。false 立即返回验收操作 ID 和状态，可用 relay_inspect 查询结果；省略时等待合并完成。'),
  mergeStrategy: z.enum(['merge','skip']).optional().describe('仅用于 Worktree 任务的 accept。默认 merge，冲突时保持 review 并交由反重力处理。skip 只验收，保留副本至保留期清理。'),
  delegate:z.enum(['subagent']).optional().describe('主对话续跑讨论时可传入，等待直系子代理 claim 后在同一 Astra 会话追问。'),
  note: z.string().max(10000).optional(), expectedNotice: z.string().uuid().optional().describe('从通知操作任务时填写通知事件 ID。'), ...context,
  difficulty: z.enum(difficulties).optional().describe('用于编码续跑。省略时保留上一轮难度。' + codingRoutes),
  model: z.enum(codingModels).optional().describe('resume 独立指定下一轮模型。编码任务可指定 gpt-6.2-astra（Astra Max）。省略时按新难度取默认模型，未改难度时沿用上一轮。讨论任务固定使用 gpt-6.2-astra。'),
  effort: z.enum(efforts).optional().describe('resume 独立指定下一轮思考等级。编码任务省略时按新难度取默认等级，未改难度时沿用上一轮。' + effortLimit + ' Astra 讨论固定 max。'),
  notifyGroup: notifyGroup.describe('仅用于 resume。省略时沿用原回传组，传 null 时本轮独立回传。'),
  ...sessionPermissions, ...timeouts,
}, 'control');
register('relay_adopt', '原对话负责派单。用户在新对话明确说「查看之前派出去的任务」时，传 scope: conversation 接管同一项目原会话中所有未结束的任务。多个候选时让用户按返回的 sourceTitle 点名，再带该标题调用。已结束的任务列为历史。无参数是只读查找。传 id 接管一张明确指定的任务。', {
  id: taskId.optional().describe('用户明确指定要接管的单笔任务 UUID。省略时只读列出候选会话。'),
  fromOrigin: taskId.optional().describe('与 id 一起提供时，核对任务当前所属对话。'),
  scope: z.literal('conversation').optional().describe('按原会话整批接管。仅当用户明确要求查看旧会话之前派出的任务或选择候选时填写。'),
  sourceTitle: z.string().trim().min(1).max(260).optional().describe('scope 为 conversation 时使用。多个候选由用户点名后填写返回的完整标题。首次调用省略。'),
  includeRemote: z.boolean().optional().describe('只读查找或接管单张任务时筛选远端 SSH 任务。'),
  adoptionProof: z.string().optional().describe('由宿主钩子填写，调用方省略。'),
  ...context,
}, 'adopt');

server.registerResource('Codex 任务面板', uri, { mimeType: 'text/html;profile=mcp-app', _meta: { ui: { prefersBorder: false } } },
  async () => ({ contents: [{ uri, mimeType: 'text/html;profile=mcp-app',
    text: panelHtml ??= readFileSync(panelPath, 'utf8'), _meta: { ui: { prefersBorder: false } } }] }));
server.registerTool('relay_board', { title: 'Codex 任务', description: '打开反重力所派 Codex 任务的只读侧面板。', inputSchema: {},
  _meta: { ui: { resourceUri: uri }, 'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Codex 任务' }] } },
}, async (_, extra) => {
  try { const { total } = await worker.request('board', { summaryOnly:true, includeGraphs:false, limit:1 }, extra.signal); return result({ total }, '任务面板，共 ' + total + ' 项。'); }
  catch (e) { return result({ offline: e.message }, e.message); }
});
server.registerTool('relay_board_changes', { description: '面板读取或等待任务状态变化。', _meta: appOnly,
  inputSchema: { selected: taskId.optional(), revision: z.string().max(100).optional(),
    autoSelect: z.boolean().optional(),
    knownRevision: z.string().max(100).optional().describe('仅在已有同一筛选、页码和图开关的完整视图时传入。'),
    templatesVersion: z.string().max(100).optional(),
    knownDiffKey: z.string().max(100).optional(),
    offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(50).default(40),
    filter: z.enum(['all', 'active', 'attention', 'done']).optional().describe('任务列表的状态筛选，默认 all。'),
    query: z.string().max(4096).optional().describe('忽略大小写，所有空白分隔的关键词均须匹配。'),
    workspace: z.string().max(4096).optional().describe('按工作目录筛选，包含该目录及子目录。'),
    workspaceHost: z.string().trim().min(1).max(140).nullable().optional()
      .describe('按执行机筛选，null 表示本机，SSH 别名表示目标机。省略时 workspace 按所有主机的派单目录筛选。'),
    includeGraphs: z.boolean().optional().describe('默认返回完整依赖图。为 false 时 graphs 为空数组，hasGraphs 仍表示是否有任务群。'),
    includeDiff: z.boolean().optional().describe('默认返回选中任务的 Diff。为 false 时优先返回变更文件摘要。'),
    ...discussionWindow },
}, async (args, extra) => {
  try { return result(await worker.request('board', args, extra.signal), '任务视图已更新。'); } catch (e) { return failure(e); }
});
process.stdin.once('end', () => worker.close());
server.server.onclose = () => worker.close();
server.connect(new StdioServerTransport()).catch(e => { console.error(e.message); process.exitCode = 1; });
