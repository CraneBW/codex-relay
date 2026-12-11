import { z } from 'zod';
import { approvalPolicies, codingModels, difficulties, efforts, permissions, sandboxModes } from './models.mjs';
import { builtinTemplateIds } from './templates.mjs';
import { maxInputFiles, maxInputPath } from './task-inputs.mjs';

export const graph = {
  graphId: z.string().trim().min(1).max(140).optional().describe('同一反重力对话内的任务群标识。'),
  graphTitle: z.string().trim().min(1).max(160).optional().describe('任务群在面板上的标题。'),
  nodeLabel: z.string().trim().min(1).max(80).optional().describe('依赖图节点短名，默认使用任务标题。'),
  dependsOn: z.array(z.string().trim().min(1).max(140)).max(24).optional().describe('同一对话内已有上游任务的 UUID 或 requestKey。全部验收后启动。'),
};
export const execution = {
  host: z.string().trim().min(1).max(140).optional().describe('执行机的 SSH 主机别名或 user@host。省略或使用 local 表示本机。'),
  cwd: z.string().max(4096).optional().describe('执行机上的绝对工作目录。SSH 派单必须提供，本机可从当前项目推断。'),
};
export const taskId = z.string().uuid();
const notifyGroup = z.string().trim().min(1).max(140).nullable().optional();
export const notification = {
  notifyGroup: notifyGroup.describe('需要集中回传的任务填相同组名，合并届时已就绪的结果。省略或传 null 时按单独立回传和验收。'),
};
export const discussionWindow = {
  discussionLimit: z.number().int().min(1).max(100).optional()
    .describe('任务详情的发言条数，默认 8，最多 100；每页按发言先后顺序返回。'),
  discussionOffset: z.number().int().nonnegative().optional()
    .describe('从最新发言向前跳过的条数，默认 0。discussionTruncated 表示本页前还有更早发言。discussionConclusion 单独返回已结束讨论的结论及作者，各页相同。'),
};
const codingRoutes = 'simple 为 Luna/low（简单修改），browser 为 Terra/medium（实际点击、填表或截图验收，纯前端开发按难度选择），standard 为 Sol/high（常规开发和调试，默认），hard 为 Sol/xhigh，exceptional 为 Sol/max。';
const effortLimit = 'Terra 可用 ultra，Luna、Sol 和 Astra 最高 max。';
const permissionPresets = 'default 按 mode 选择沙盒并按需审批，auto 保留同样的沙盒并免审批，full 为完全开放权限（danger-full-access + never）。只读和可写沙盒默认允许联网。mode 为 read 时仅可使用 read-only 沙盒，禁止 full。';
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
const reportSections = z.array(z.enum(['goal','diff','activity','discussion','full'])).max(5).default([]);

export const relayTools = {
  dispatch: {
    description: '派发实现、修复或测试。常见任务可用 template（' + builtinTemplateIds + '）。收到任务 ID 后结束本轮，交付或阻塞会唤醒原对话。',
    shape: {
      requestKey: z.string().trim().min(1).max(140).describe('本对话内唯一且可重试的任务标识；重试用原值。'),
      template: z.string().trim().min(1).max(160).optional().describe('预设 ID、名称或别名。提供时可省略 title 和 goal。'),
      title: z.string().trim().min(1).max(160).optional().describe('普通派单必填。模板派单可覆盖默认标题。'),
      goal: z.string().trim().min(1).max(24000).optional().describe('普通派单必填。模板派单中作为追加说明。'),
      goalMode: z.boolean().optional().describe('仅在用户要求使用 /goal 时传 true，让执行端 Codex 使用原生目标模式。'),
      inputFiles: z.array(z.string().min(1).max(maxInputPath)).max(maxInputFiles).optional()
        .describe('只读任务已指定的小型文本输入，填写相对执行目录的路径。执行端在首轮预读，每个文件最多 4 KiB。'),
      target: z.string().trim().min(1).max(4096).optional().describe('模板任务范围，例如文件、模块、测试或待审查的变更。'),
      ...execution, mode: z.enum(['read','write']).optional().describe('read 默认只读沙盒，write 默认工作区写入沙盒并参与写锁。普通派单默认 write。'),
      worktree: z.boolean().optional().describe('用于本机 write 任务。以 Git 当前 HEAD 建立独立副本，验收时合入原仓库。'),
      difficulty: z.enum(difficulties).optional().describe(codingRoutes),
      model: z.enum(codingModels).optional().describe('指定编码模型，省略时按 difficulty 选择。'),
      effort: z.enum(efforts).optional().describe('指定思考等级，省略时按 difficulty 选择。' + effortLimit), ...sessionPermissions, ...timeouts, ...graph, ...notification,
    },
  },
  templates: { description: '列出可用于 relay_dispatch 的内置和自定义任务模板，包含 ID、默认派单参数和可复制的派单短句。', shape: {} },
  inspect: {
    description: '读取本对话的任务。指定 id 查看单笔结果，指定 items 核对同条通知的多笔结果，省略两者查看列表。',
    shape: {
      id:taskId.optional(), offset:z.number().int().nonnegative().optional(),
      items:z.array(z.object({ id:taskId, expectedNotice:taskId,
        action:z.enum(['review','acknowledge']) })).min(1).max(10).optional()
        .describe('按通知批量开始处理。逐笔填写事件和操作。验收选择 review，阻塞或子代理回报选择 acknowledge。'),
      review:z.boolean().optional().describe('由当前负责的主对话开始核对。编码任务使用 true 和当前事件 expectedNotice 开始逐项验收，Astra 讨论交回后使用 true 开始审核。'),
      waitForUser:z.boolean().optional().describe('用户指定亲自验收时，与 review: true 和当前 expectedNotice 一起传 true 暂停催办。传 false 恢复主对话审核。'),
      acknowledge:z.boolean().optional().describe('负责的对话开始处理阻塞或子代理讨论回报时使用 true，并提供该任务当前的 expectedNotice。'),
      include:reportSections
        .describe('默认返回结论、证据、变更文件和末条命令状态。按需附加任务原文、补丁、日志、讨论记录或全部详情。'),
      expectedNotice:taskId.optional().describe('从通知进入时可填写当前事件 ID。'), ...discussionWindow,
    },
  },
  control: {
    description: '在原会话 steer 或 resume。takeover 等执行停止后交出工作区，ask_user 等待用户，cancel 取消。accept 需先通过 relay_inspect 打开本轮审核，再带同一 expectedNotice 和实际核对依据。讨论子代理用 claim 或 handover，交接写结论、证据与分歧。主对话审核后可验收或追问。权限参数用于 resume。',
    shape: {
      id: taskId.optional(), action: z.enum(['steer','takeover','resume','ask_user','accept','cancel','claim','handover']),
      items:z.array(z.strictObject({ id:taskId, expectedNotice:taskId, note:z.string().trim().min(1).max(3500),
        mergeStrategy:z.enum(['merge','skip']).optional() })).min(1).max(10).optional()
        .describe('批量 accept 时用 items 代替 id，逐笔提供已审核的当前事件与核对依据。工作树的合并可返回处理中。'),
      resumeIntent: z.enum(['recover','followup']).optional().describe('用于 resume。连接中断后用 recover 核对原轮次；有明确的新指令时用 followup，核对原轮次后在同一会话执行 note 一次。省略时，连接中断按原轮次恢复，正常续跑按追加指令处理。'),
      cascade: z.boolean().optional().describe('用于 cancel。为 true 时一并取消同一对话内仍在排队的直接和间接下游。默认 false。'),
      waitForMerge: z.boolean().optional().describe('仅用于工作树的合并验收。false 立即返回验收操作 ID 和状态，可用 relay_inspect 查询结果；省略时等待合并完成。'),
      mergeStrategy: z.enum(['merge','skip']).optional().describe('仅用于 Worktree 任务的 accept。默认 merge，冲突时保持 review 并交由反重力处理。skip 只验收，保留副本至保留期清理。'),
      delegate:z.enum(['subagent']).optional().describe('主对话续跑讨论时可传入，等待直系子代理 claim 后在同一 Astra 会话追问。'),
      note: z.string().max(10000).optional(), expectedNotice: z.string().uuid().optional().describe('从通知操作任务时填写通知事件 ID。'),
      include:reportSections.describe('默认返回操作回执。按需附加 goal、diff、activity、discussion 或 full。'),
      difficulty: z.enum(difficulties).optional().describe('用于编码续跑。省略时保留上一轮难度。' + codingRoutes),
      model: z.enum(codingModels).optional().describe('resume 独立指定下一轮模型。编码任务可指定 gpt-6.2-astra（Astra Max）。省略时按新难度取默认模型，未改难度时沿用上一轮。讨论任务固定使用 gpt-6.2-astra。'),
      effort: z.enum(efforts).optional().describe('resume 独立指定下一轮思考等级。编码任务省略时按新难度取默认等级，未改难度时沿用上一轮。' + effortLimit + ' Astra 讨论固定 max。'),
      notifyGroup: notifyGroup.describe('仅用于 resume。省略时沿用原回传组，传 null 时本轮独立回传。'),
      ...sessionPermissions, ...timeouts,
    },
  },
};

export const boardFields = { selected: taskId.optional(), revision: z.string().max(100).optional(),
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
    ...discussionWindow };
