---
name: codex-playbook
description: 为编码派单、换号接管、阻塞接手、实验设计、结果复核和方案讨论提供可直接使用的中文提示词。用户想使用 Codex 调度台、选择派单档位或与 Astra Max 讨论时使用。
---

# Codex 调度台提示词

方括号中填入当前任务的信息。直接在反重力对话中使用。材料可以是工作目录中的文件、测试输出或一小段观察记录。

## 编码派单

> 请在当前工作目录完成 [目标]。已有行为 [需要保留的行为]，验收方式是 [测试命令或可观察结果]。先判断影响范围、未知因素和验证成本，再把任务派给合适的 Codex 模型。结束时给我改动文件和实际验收结果。

简单修改用 `simple`（Luna / `low`）。需要在浏览器实际点击、填表或截图验收时用 `browser`（Terra / `medium`），纯前端代码修改按开发难度选档。常规开发和调试用 `standard`（Sol / `high`），省略 `difficulty` 时也用这档。困难任务用 `hard`（Sol / `xhigh`），极高难度或错误代价高时用 `exceptional`（Sol / `max`）。

首次派单可用 `model`（完整模型 ID）和 `effort` 独立覆盖，省略的参数按难度取默认值。需要更强能力时，可在 `relay_dispatch` 或编码 `resume` 显式指定 `model: 'gpt-6.2-astra'`，并配合 `effort: 'max'`。Terra 可用 `ultra`，Luna、Sol 和 Astra 最高 `max`。任务面板的列表、依赖图和详情随任务更新显示当前模型和思考等级。

反重力先写清工作范围、相关文件或证据、需要保留的行为和验收方式，再按剩余判断量选档。原本因描述粗略可能需要 Sol / `high` 的任务，在执行路径明确后可传 `model: 'gpt-6.2-sol'` 和 `effort: 'low'` 或 `medium`。复杂排障或高代价变更仍按实际难度选档。

会话默认用 `permission: default`，按任务 `mode` 使用 `read-only` 或 `workspace-write`，并采用 `on-request` 按需审批。用户已授权免审批且操作可在所选沙盒完成时，用 `auto`（同一沙盒 + `never`）。只有用户明确要求完全开放，或已授权需要跨工作区、联网等操作且明确涵盖解除沙盒与免审批时，才用 `full`（完全开放权限，`danger-full-access` + `never`）。选择足以完成已授权操作的最小权限。

可分别用 `sandbox` 选择只读、工作区写入或解除 Codex 沙盒，用 `approvalPolicy` 选择 `on-request` 按需审批、`untrusted` 对非可信命令请求审批，或 `never` 免审批。`mode: read` 只能用 `read-only`，禁止 `full`。面板列表、依赖图和任务头部显示当前权限，详细信息可查看完整的沙盒模式和审批策略。

> 请在我已授权的 [操作范围] 内完成 [目标]。本任务允许在当前沙盒内免审批，请用 `permission: auto` 派单。若确实需要扩大授权，先说明具体操作并征求我的确认。

## 一句话模板派单

| 在反重力对话中说 | `relay_dispatch` 的 `template` | 默认设置 |
| --- | --- | --- |
| 用修失败测试模板处理当前项目。 | `fix-tests` | 可写，`standard` |
| 帮我给 [模块] 补测试。 | `add-tests` | 可写，`standard` |
| 做一次代码审查，范围是 [文件或变更]。 | `code-review` | 只读，`hard` |
| 排查并修复 [缺陷]。 | `bugfix` | 可写，`standard` |

反重力可直接传 `template` 和稳定的 `requestKey`。用 `target` 指定范围，`goal` 补充条件，`title` 可省略。各模板默认关闭独立工作树。显式传入的 `mode`、`difficulty`、`model`、`effort` 和 `worktree` 优先。任务面板的“模板”可复制派单短句，`relay_templates` 可查询全部预设。

自定义模板使用工作进程环境变量 `CODEX_RELAY_TEMPLATES` 中的 JSON，省略时读取 `~/.gemini/config/codex-relay-templates.json`。支持含 `id` 的对象数组，或以 ID 为键的对象。用相同 ID 覆盖内置字段。新模板至少提供 `name` 和 `goal`，可添加 `title`、`description`、`aliases`、`acceptanceCriteria`、`promptHint` 和默认派单参数。`aliases` 和 `acceptanceCriteria` 均为字符串数组。配置变更导致目标或派单参数变化时，使用新的 `requestKey`。

## 并行拆解与依赖图

> 请把对 [实验结果或研究材料] 的复核拆成同一任务群。先并行派出只读的「原始证据核对」和 Astra Max「反例与替代解释」两项。原始证据在 [路径]，请重点核对 [分母、对照或异常样例]。在议题里写下对 [可能解释] 的初步判断和可核对的材料。再派「汇总」节点，依赖前两项。逐一核对上游的证据并用 `accept` 写入验收备注，全部通过后由系统自动启动汇总。最后列出双方一致的发现、仍有分歧的问题和最小验证步骤。

同一批任务共用 `graphId`，用 `graphTitle` 标注任务群，用 `nodeLabel` 标注每项短名。先派上游，再在汇总节点的 `dependsOn` 填已派上游的任务 UUID 或 `requestKey`。同目录只读任务可并发，互不包含的目录可分别跑独立写任务，同目录及上下级目录的写任务会排队。点击图中节点可看证据、验收状态和排队原因。需要集中回传的任务共用 `notifyGroup`。其他任务按完成时间独立送达并分别验收。

## 换号后接管派单

> 查看之前派出去的任务。

在连接同一调度台的项目下使用。若 Relay 列出候选原会话，按提示回复「接手『[标题]』」。选定会话后，未结束的任务由新对话继续处理，已结束的任务列为历史。

## 阻塞交接

> 先查 [错误或失败测试] 的原始输出和已经尝试的方法。提出一个与前次不同、能被证据推翻的解释，并写明验证它需要观察什么。如果必须亲自动手，等 Codex 交出工作目录后再修改。记录结果，再交还原会话。新证据显示难度改变时可以换模型、调整思考程度。只有需要我决策或确实没有新线索时再问我。

调用 `resume` 时可单独改 `model` 或 `effort`，也可同时改。给出 `difficulty` 时，省略的参数按新难度取默认值。省略 `difficulty` 时，省略的参数沿用上一轮。

恢复上一次中断时，用 `resumeIntent: 'recover'` 核对原轮次。需要根据新证据继续工作时，用 `resumeIntent: 'followup'` 把新指令放进 `note`。

`resume` 可分别调整 `sandbox` 和 `approvalPolicy`。显式传 `permission` 时，省略项按新预设取值；省略 `permission` 时，未指定的项沿用上一轮。遇 `requestApproval` 且请求超出已授权范围时，先用 `ask_user` 并在原对话中确认授权，禁止静默升级到 `full`。

## 与 Astra Max 讨论

> 请与 Astra Max 讨论 [议题]。任务目标是 [目标]，我的初步判断是 [判断]，相关材料和限制是 [材料与约束]。请交付结论、依据和仍存的分歧。

主对话可用 `delegate: 'subagent'` 登记议题，再把任务 ID、目标、必要背景、约束和交付要求交给直系子代理。子代理用 `claim` 启动，用 `resume` 在原 Astra 会话追问，讨论结束后用 `handover` 回传。各方可保留分歧。

> 收到讨论结论后，请在主对话开始审核。需要续办时，只将 [具体问题与必要证据] 交回原任务。

主对话开始审核时用 `relay_inspect(id, review: true)`，写定论用 `accept`。需要让子代理继续时，用 `resume(delegate: 'subagent', note)`，再由直系子代理认领。派单和追问只携带本轮任务材料。
