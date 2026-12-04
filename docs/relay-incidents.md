# Relay 历史故障 benchmark

在源码检出目录运行 `npm run build`，再运行 `npm run bench -- --incidents`。可在 `--incidents` 后指定一个或多个场景名，例如 `npm run bench -- --incidents ssh-backend-route async-acceptance`。每个场景使用独立的临时数据及端点，通过 Relay 的 MCP、钩子和后台组件验证结果。耗时含进程启动和故意设置的断线等待，可用于排查回归。

| 场景 | 曾出现的问题与通过条件 |
| --- | --- |
| `ssh-backend-route` | Mac 通过 Arch SSH Hub 派单时，MCP 和通知端从不同目录解析相对配置名，已完成与阻塞通知留在队列。相对和绝对配置名必须算出同一个地址。桌面与 SSH 同时存在时分别回各自原对话。待投递事件在后台恢复或旧地址经原对话修复后保留原事件 ID。普通对话与错误后台类型不能改绑。 |
| `legacy-reply-route-upgrade` | 地址计算修好后，升级前的任务仍可能报投递失败。新版启动时要自动修复已知安装版本写入的地址，补送待验收和阻塞事件，并修好还未产出结果的任务。保留原收件对话与事件 ID，未经识别的地址和验收状态保持原样。 |
| `async-acceptance` | 多个对话并行时，慢单或失败通知拖住同一对话的快单，部分任务未实际验收即显示通过。独立回传允许乱序到达。只合并反重力指定的组内就绪结果。每一项须凭当前事件单独核对，重跑生成新事件。 |
| `handoff-recovery` | 已投递却未开始验收，以及阻塞通知无人处理。未确认的原事件可重试，后台重启后状态可恢复。配额错误和用户主动等待分别处理，正常进展可停催。 |
| `account-adoption` | 切换账号后以为还是原对话，旧账号继续收件，懒加载工具也可能没有触发宿主钩子。直接与懒加载入口都须尊重显式接管，同项目消歧后可按标题接管，无需用户复制 ID。接管保留事件与 Codex 会话，后续回传由新对话负责。 |
| `ssh-dispatch-resume` | 隧道断开、目标目录无效、远端无 Codex，或连接中断时回执未收到。确认主机、路径和原生会话名，重连沿原会话取回原执行结果，同名新单使用独立会话，目标失败时禁止落到本机执行。 |
| `ssh-writer-reconnect` | SSH 中断时原执行端可能还在写。停止未获确认前维持写锁，后续任务等执行端交出目录，重新连接后核对原轮次。 |
| `restart-reconciliation` | 服务重启前已有远端结果或原轮次仍在执行。回执丢失和分页历史均须先核对原任务，再恢复或执行明确的下一轮，避免重复启动。 |
| `stale-runtime` | 磁盘已更新，活跃会话仍连接旧 MCP 或后台组件。诊断须识别构建和协议差异，涉及 SSH、接管和指定续跑意图的操作须显示旧后台错误。 |
| `discussion-review` | 审核提示词若进入共享前缀，会在派单、讨论或续派提前读取和泄漏。只在主对话进入审核时读取，复核问题继续使用原 Astra 会话且排除专用提示词。 |
| `execution-prompt-scope` | ChatGPT Community 的宿主插件曾在共享配置的执行进程中加载。检查本机和 SSH 读写启动参数、实际首轮和续跑文本、运行中补充指令，以及验收指南和通知只留在负责对话。 |
| `community-idle-auto-acceptance` | ChatGPT Community 原对话空闲后，交付通过 App Server 开启该对话的新轮次。模型用当前事件 ID 开始核对并验收，任务变为 `done`。 |
| `dsh-idle-auto-acceptance` | DSH 原对话空闲后，交付经 `agent.steer` 进入该对话的模型轮次。模型核对并验收同一交付事件，任务变为 `done`。 |

## ChatGPT Community 与 DSH 空闲自动验收实测

2026-12-04 在 Arch 分别用两端的原生派单工具向真实 Codex CLI 派了一张只读单。Codex 延时后报告操作系统、临时工作目录和标记文件内容。两端首轮各收到一条用户消息，派单后回到空闲。交付使同一个对话开启第二轮，期间没有新增用户消息。原对话模型调用 `relay_inspect(review: true)`，核对三项输出，再用同一任务 ID 和事件 ID 调用 `relay_control(action: "accept")`。以任务库记录的 `done` 为验收终点。

| 宿主 | 原对话空闲至自动开轮 | 自动开轮至任务完成 | 新增用户消息 |
| --- | ---: | ---: | ---: |
| ChatGPT Community | 37.948 秒 | 9.760 秒 | 0 |
| DSH Web 0.2.2-rc.1 | 41.067 秒 | 18.019 秒 | 0 |

空闲区间包含刻意延时、Codex 执行和结果回传。Community 通过 App Server 回读两个轮次及工具调用，DSH 通过原生会话事件观察第二轮并确认模型实际读取了 Relay 通知。两端都用任务库交叉核对最终状态。

用以下命令复验两个 benchmark 场景。它们用测试替身回归宿主投递与验收接口，并检查[脱敏实测记录](../tests/fixtures/idle-auto-acceptance.json)中的轮次、事件关联和最终状态。命令无需模型凭据。

```sh
npm run build
npm run bench -- --incidents community-idle-auto-acceptance dsh-idle-auto-acceptance
```

实机重跑时，在待测宿主的临时项目中放一个标记文件，让真实 Codex CLI 延时约 30 秒后只读核查，派单对话先结束首轮。等待原对话自动开启第二轮，查看宿主工具记录中的 `relay_inspect` 和 `relay_control` 参数，再核对任务库或面板中的完成状态。

## 真实主机复验

自动场景使用 SSH 和 Codex 的测试替身，实际 Tailscale DNS、Antigravity WebSocket 与前端会话恢复需要在两台主机上单独确认。

1. 从 Mac 的反重力 SSH 窗口连接 Arch，确认远程窗口正常加载、Relay 面板能读数据，且宿主和后台报告同一构建。出现 WebSocket 存活探测超时或 Tailscale DNS 告警时，记录出现在哪一层和能否重连。
2. 在临时项目中派两张无副作用的轻量单，分别使其进入待验收和阻塞。确认原对话收到对应事件，并在该对话处理。另一个会话能看到自己发出的任务，接管前不会收到前一对话的结果。
3. 用配置好的持久 SSH 别名从 Mac 派到 Arch，再从 Arch 派到 Mac。核对目标机和工作目录，检查目标机原生会话名称，追问后确认沿用同一会话。用不可达的测试目标确认失败原因清楚，且本机没有新增执行会话。
