import { z } from 'zod';
import { maxDiscussionNote } from './discussion.mjs';
import { terminalLimits } from './task-contract.mjs';
import { discussionModels, discussionEfforts, approvalPolicies, codingModels, difficulties, efforts, permissions, sandboxModes } from './models.mjs';
import { builtinTemplateIds } from './templates.mjs';
import { maxInputFiles, maxInputPath } from './task-inputs.mjs';

export const graph = {
  channel:z.string().trim().min(1).max(80).optional().describe('工作通信频道。同一对话给多单指定同名频道，允许执行者用 relay_peer 主动交换消息。默认关闭。'),
  graphId: z.string().trim().min(1).max(140).optional().describe('本对话任务群 ID。'),
  graphTitle: z.string().trim().min(1).max(160).optional().describe('任务群标题。'),
  nodeLabel: z.string().trim().min(1).max(80).optional().describe('节点短名，默认任务标题。'),
  dependsOn: z.array(z.string().trim().min(1).max(140)).max(24).optional().describe('本对话上游的 UUID 或 requestKey。全部验收后启动。'),
};
export const execution = {
  host: z.string().trim().min(1).max(140).optional().describe('SSH 别名或 user@host。省略或 local 为本机。'),
  cwd: z.string().max(4096).optional().describe('目标机绝对目录。SSH 必填，本机默认当前项目。'),
};
export const taskId = z.string().uuid();
const notifyGroup = z.string().trim().min(1).max(140).nullable().optional();
export const notification = {
  notifyGroup: notifyGroup.describe('同组只合并已就绪回执。省略或 null 为独立回传。'),
};
export const discussionFields = {
  requestKey:z.string().trim().min(1).max(140), title:z.string().trim().min(1).max(160),
  question:z.string().trim().min(1).max(6000), position:z.string().trim().min(1).max(7000).describe('当前判断或疑点。'),
  materials:z.string().max(10000).optional().describe('证据、路径和约束。'),
  model:z.enum(discussionModels).optional().describe('默认 gpt-6.3-astra。'),
  effort:z.enum(discussionEfforts).default('max').describe('优先 max。持续模式用 persistent。ultra 和 persistent 仅限 Astra 6.3。'),
  ...graph,
};
export const discussionWindow = {
  discussionLimit: z.number().int().min(1).max(100).optional()
    .describe('按发言顺序返回，默认 8 条。'),
  discussionOffset: z.number().int().nonnegative().optional()
    .describe('从最新发言向前跳过的条数，默认 0。'),
};
const codingRoutes = 'simple=Luna/low，browser=Terra/medium（实际浏览器操作），standard=Sol/high（默认），hard=Sol/xhigh，exceptional=Sol/max。';
const effortLimit = 'ultra 适用于 Terra 和 Astra 6.3。持续模式 persistent 仅限 Astra 6.3，选此档时省略 model 自动使用 Astra 6.3。';
const sessionPermissions = {
  permission: z.enum(permissions).optional().describe('default 按模式选沙盒并按需审批。auto 保留沙盒并免审批。full 解除沙盒与审批限制。auto/full 需授权，read 禁用 full。默认联网。'),
  sandbox: z.enum(sandboxModes).optional().describe('单独覆盖沙盒。read 仅用 read-only。'),
  approvalPolicy: z.enum(approvalPolicies).optional().describe('单独覆盖审批。on-request 按需，untrusted 审批非可信命令，never 免审批。'),
};
const timeouts = {
  idleTimeoutMs: z.number().int().nonnegative().optional().describe('RPC 无活动毫秒上限（默认30分钟，持续模式同样适用），0 关闭。省略沿用原值或默认。'),
  commandTimeoutMs: z.number().int().nonnegative().optional().describe('命令无输出或状态变更的毫秒上限（默认10分钟），0 关闭。省略沿用原值或默认。'),
  timeoutMs: z.number().int().min(1).optional().describe('单轮总毫秒上限，首次省略为不限，续跑省略沿用。'),
};
const reportSections = z.array(z.enum(['goal','diff','activity','discussion','full'])).max(5).default([]);

export const relayTools = {
  dispatch: {
    description: '派任务给 Codex。交付或阻塞会唤醒原对话。内置模板 ' + builtinTemplateIds + '。',
    shape: {
      requestKey: z.string().trim().min(1).max(140).describe('本对话内唯一，重试沿用。'),
      template: z.string().trim().min(1).max(160).optional().describe('预设 ID、名称或别名。'),
      title: z.string().trim().min(1).max(160).optional().describe('普通派单必填，可覆盖模板标题。'),
      goal: z.string().trim().min(1).max(terminalLimits.dispatch).optional().describe('目标、约束和通过条件。普通派单必填，模板中用于补充。'),
      goalMode: z.boolean().optional().describe('原生 /goal 用 true。4000 字符含标记和依赖材料，超长自动转为执行机文件。'),
      inputFiles: z.array(z.string().min(1).max(maxInputPath)).max(maxInputFiles).optional()
        .describe('普通只读任务首轮预读的小型文本。相对执行目录，每个最多 4 KiB。'),
      target: z.string().trim().min(1).max(4096).optional().describe('模板的文件、模块或测试范围。'),
      ...execution, mode: z.enum(['read','write']).optional().describe('read 只读。默认 write，使用工作区写入与写锁。'),
      worktree: z.boolean().optional().describe('本机 write 从当前 Git HEAD 建独立副本，验收默认合入。'),
      difficulty: z.enum(difficulties).optional().describe(codingRoutes),
      model: z.enum(codingModels).optional().describe('覆盖难度的默认模型。选 Astra 时优先 gpt-6.3-astra。'),
      effort: z.enum(efforts).optional().describe('覆盖 difficulty 的默认思考等级。' + effortLimit), ...sessionPermissions, ...timeouts, ...graph, ...notification,
    },
  },
  templates: { description: '列出派单模板、默认参数和示例。', shape: {} },
  inspect: {
    description: '查看本对话任务。用 id 单查，items 批量核对，省略时列出。结果若有 result.previewOnly，按 result.readFull 读完再验收。diffReplyKey 和增量中的同名键用于补丁全文分页。',
    shape: {
      id:taskId.optional(), offset:z.number().int().nonnegative().optional(),
      messagesAfter:z.number().int().nonnegative().optional().describe('仅派单方。与 id 单独使用，从 0 读取该任务收发的频道消息，按 nextAfter 续读。'),
      replyKey:z.string().max(160).optional().describe('传 result.replyKey、历史发言 messageKey 或补丁 diffReplyKey。固定同一键配合 replyOffset。'),
      filesKey:taskId.optional().describe('变更清单版本。changedFilesPreview 为真时配合 filesOffset 逐页核对。'),
      filesOffset:z.number().int().nonnegative().optional().describe('文件序号，从 0 开始。固定 filesKey，沿用 nextOffset 直到 null。'),
      replyOffset:z.number().int().nonnegative().optional().describe('按 id 从 0 开始分段读回复或补丁全文，沿用 replyKey 和返回的 nextOffset，直到 nextOffset 为 null。'),
      items:z.array(z.object({ id:taskId, expectedNotice:taskId,
        action:z.enum(['review','acknowledge']) })).min(1).max(10).optional()
        .describe('逐项填事件。交付用 review，阻塞或子代理回报用 acknowledge。'),
      review:z.boolean().optional().describe('主对话带当前事件开始审核。Astra 讨论须先交回。'),
      waitForUser:z.boolean().optional().describe('人工验收配合 review 和当前事件传 true 暂停催办，false 恢复。'),
      acknowledge:z.boolean().optional().describe('带当前事件开始处理阻塞或子代理讨论回报。'),
      include:reportSections
        .describe('按需附加原文、补丁、日志、讨论或全部详情。'),
      expectedNotice:taskId.optional().describe('当前通知事件 ID。'), ...discussionWindow,
    },
  },
  control: {
    description: '按原任务操作。accept 需先审核，再带同一事件和核对依据。takeover 等执行停止，ask_user 等用户。讨论用 claim 或 handover，交接写结论、证据和分歧。',
    shape: {
      id: taskId.optional(), action: z.enum(['steer','takeover','resume','ask_user','accept','cancel','claim','handover']),
      items:z.array(z.strictObject({ id:taskId, expectedNotice:taskId, note:z.string().trim().min(1).max(3500),
        mergeStrategy:z.enum(['merge','skip']).optional() })).min(1).max(10).optional()
        .describe('批量 accept 时替代 id，最多十笔，每笔依据最多3500字符。逐项检查错误，异步合并后查询至 done。'),
      resumeIntent: z.enum(['recover','followup']).optional().describe('recover 只核对原轮，可省略 note。followup 需非空 note，执行一次追加指令。省略时按当前状态判断。'),
      cascade: z.boolean().optional().describe('cancel 时同时取消仍排队的全部下游，默认 false。'),
      waitForMerge: z.boolean().optional().describe('工作树合并默认等结果。false 返回操作回执，可用 relay_inspect 查询。'),
      mergeStrategy: z.enum(['merge','skip']).optional().describe('工作树 accept 默认合入，冲突保持 review。skip 只验收。'),
      delegate:z.enum(['subagent']).optional().describe('讨论 resume 后等直系子代理 claim。'),
      note: z.string().max(maxDiscussionNote).optional().describe('单笔讨论追问、交接和验收最多 64000 字符，其余操作最多 10000。'),
      expectedNotice: z.string().uuid().optional().describe('当前通知事件 ID。'),
      include:reportSections.describe('默认仅回执，可附加详情。'),
      difficulty: z.enum(difficulties).optional().describe('编码续跑需保留模型和档位时省略难度，持续模式重传同一难度也会保留，改难度会重置。讨论禁止传难度。' + codingRoutes),
      model: z.enum(codingModels).optional().describe('resume 省略沿用，改难度时按新难度。讨论仅限 Astra。'),
      effort: z.enum(efforts).optional().describe('resume 省略沿用，改难度时按新难度。讨论优先 max。' + effortLimit),
      notifyGroup: notifyGroup.describe('resume 省略沿用，null 独立回传。'),
      ...sessionPermissions,
      permission:sessionPermissions.permission.describe('仅 resume。给定预设时按预设补全权限，省略则沿用。auto/full 需授权，只读禁止 full。'),
      ...timeouts,
    },
  },
};

export const boardFields = { selected: taskId.optional(), revision: z.string().max(100).optional(),
    autoSelect: z.boolean().optional(),
    knownRevision: z.string().max(100).optional().describe('仅在已有同一筛选、页码和图开关的完整视图时传入。'),
    templatesVersion: z.string().max(100).optional(),
    knownDiffKey: z.string().max(100).optional(),
    filesKey:taskId.optional(), filesOffset:z.number().int().nonnegative().optional(),
    offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(50).default(40),
    filter: z.enum(['all', 'active', 'attention', 'done']).optional().describe('任务列表的状态筛选，默认 all。'),
    query: z.string().max(4096).optional().describe('忽略大小写，所有空白分隔的关键词均须匹配。'),
    workspace: z.string().max(4096).optional().describe('按工作目录筛选，包含该目录及子目录。'),
    workspaceHost: z.string().trim().min(1).max(140).nullable().optional()
      .describe('按执行机筛选，null 表示本机，SSH 别名表示目标机。省略时 workspace 按所有主机的派单目录筛选。'),
    includeGraphs: z.boolean().optional().describe('默认返回完整依赖图。为 false 时 graphs 为空数组，hasGraphs 仍表示是否有任务群。'),
    includeDiff: z.boolean().optional().describe('默认返回选中任务的 Diff。为 false 时优先返回变更文件摘要。'),
    ...discussionWindow };
