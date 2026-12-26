# 终端使用和新入口接入指南

Relay 0.6.0 让本机命令行、MCP 和 Node.js 宿主共用终端后台。新客户端只需选择一种连接方式，保存任务与原对话的对应关系。入口进程可以随时退出。后台已接收的任务继续运行，重新连接后可读到待处理回执。

## 在选中的项目里派单

先安装 `node scripts/install-cli.mjs`，确认 `relay health --json` 显示协议支持 15。以下命令在同一个项目目录执行。也可以给每条命令加 `-C "$project"`。

```sh
# 派单并等本轮回传，正文直接进入标准输出
relay run --raw -- '概括本项目的测试入口，列出可复核的文件路径'

# 异步派单，保存完整 ID。关闭终端后仍可继续
id=$(relay dispatch --id-only --key test-map-01 -- '列出当前分支缺少测试的场景')
relay watch "$id"
relay reply "$id" --raw > result.md
relay reply @test-map-01 --wait -- '只展开第一个场景，给出最小复现步骤'
relay review "$id" --diff --json
```

普通任务默认只读。修改共享目录传 `--write`。另建 Git 副本用 `--worktree`，已包含写模式。输入为 `-` 时从标准输入读。选用 Astra 6.3 持续模式加 `--effort persistent`。只读讨论示例为 `relay discuss --position '优先覆盖写锁冲突' --wait -- '还漏掉哪些并发情况？'`。

- `relay watch ID --json` 按行输出进展和最终状态。等待超时只停止本次等待。`--raw` 在还没有完整结果时返回退出码 2，任务失败、阻塞等业务状态以 `--json` 为准。`reply ID` 读回传，带正文才会追问。
- `relay list` 找回本目录任务。ID 可用唯一的至少八位前缀或 `@重试键`。同一请求重试保持键和参数完全一致，新任务用新键。`relay events --follow --json` 先列待处理回执，再只输出变化。重开订阅会重放仍待处理的事件。
- 长正文、补丁和复核增量分别看 `result.replyKey`、`diffReplyKey`、`worktreeReviewDelta.diffReplyKey`。对每个键执行 `relay read "$id" --key "$key" --all`。文件清单执行 `relay files "$id" --key "$filesKey" --all`，按 JSONL 读取。若 `diffTruncated` 为真，另查实际执行目录。
- 交付或阻塞时先 `relay review "$id" --notice "$notice"`。核对本轮文件、测试和证据，达标后用 `relay accept "$id" --notice "$notice" -- "$evidence"`。需补充时用 `relay reply "$id" --notice "$notice" --wait -- "$instructions"`。其中 `notice` 是本轮 `noticeId`，依据和下一步必须来自实际核对。只在 `done` 后报告验收完成。
- 执行效果不明时先 `relay recover "$id" --wait` 核查原轮，同时检查实际写入和外部操作。`steer` 用于运行中纠偏。确需本人决定时 `ask-user`。不能通过反复派发相同写操作处理断线。

## 集中查看任务和工作树

```sh
relay ps --json
relay ps --all
relay worktrees --check
relay worktrees --repo "$(git rev-parse --show-toplevel)" --all --json
```

同一机器、同一用户、同一个调度目录内的新版执行后台合计最多运行 64 笔。`CODEX_RELAY_MAX_CONCURRENT` 只能压低所在后台的份额。项目写锁、依赖、等待用户和远端限制照常生效。`ps` 汇总已登记后台，包含离线来源。本机总览限终端用户使用。入口只能查看和处理本会话所属任务。

新副本集中在 `~/.local/state/codex-relay-hub/worktrees/<任务ID>`。`--check` 核对 Git 登记和路径，列出丢失、无对应任务的目录及清理失败。旧副本留在原路径，历史记录继续可查。验收时默认合入，冲突保留现场，`--skip-merge` 仅验收。全局命令不执行清理、移动或强制合并。

## 让执行者交换证据

同一会话内给需要协作的任务显式指定相同 `channel`。例子中先让两边并行，避免把互相等待的任务设为上下游。

```sh
a=$(relay dispatch --channel api-01 --key api-01-a --id-only -- '核对接口定义，用 relay_peer 广播字段清单和证据路径')
b=$(relay dispatch --channel api-01 --key api-01-b --id-only -- '检查调用方，用 relay_peer 读取同伴证据，独立核对后回复')
relay messages "$a" --all --json
relay messages "$b" --after 0 --json
```

- 新任务和新讨论从独立空线程开始。只提供运行时规则、任务说明、主动指定的材料和依赖。不会自动注入主对话、AGENTS.md、个人技能、记忆或频道记录。续答保留该任务自己的历史。执行者仍能在授权范围内按任务需要查文件。
- `relay_peer` 支持 `members`、`send`、`read`、`wait`。省略 `to` 广播，定向消息用成员完整 ID。单条正文最多 4096 个 UTF-16 单元，重发沿用 `key`。首次 `after=0`，按 `nextAfter` 续读，每页 16 条。一次等待最长 20 秒。收件方自行读取，收到消息不重启已结束的任务。
- 频道名限 1–80 个 UTF-16 单元。频道按任务库、原对话和本次成员组隔离。全部结束后重用名称会另开一组。转交后停止参与原组。派单方用 `relay_inspect({id,messagesAfter:0})` 核对该任务收发的消息，读至 `hasMore=false`。消息只作证据，不授予权限。`dependsOn` 控制启动次序，`notifyGroup` 只合并通知。

## 把新宿主接进来

由可信宿主绑定一个本地项目、一个入口名和一个稳定对话 ID。入口名须匹配 `^[a-z][a-z0-9._-]{0,63}$`，对话 ID 为 1–256 个字符。使用宿主保存的账户与对话标识，避免用标题或每次启动的新随机数。多用户宿主必须先核实登录者对该项目和会话的授权。此三元组负责路由，本机同一系统用户具有管理权。

### MCP

每个会话启动一个实例，传入宿主生成的固定参数。默认使用 [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)，标准输出只承载协议。下面的会话示例可以替换成任何应用的会话标识。

```sh
relay mcp --client editor --session project-42 -C "$PWD"
```

支持本地 Streamable HTTP 的宿主可以用下列命令。将独立的随机令牌经进程环境传入服务，并由可信客户端发送 `Authorization: Bearer <token>`。建议至少 32 字节随机数据转为十六进制。令牌留在宿主，不写进对话、网页或参数。

```sh
relay mcp --client editor --session project-42 -C "$PWD" --http 0
```

端口 0 自动选择空闲端口，地址从标准错误第一条服务 JSON 的 `url` 获取。限 `127.0.0.1` 的 `POST /mcp`，正文上限 1 MiB，校验 Host、Origin 和令牌。无服务器会话 ID。断线用同一绑定重接。外部网络与浏览器页面须经过各自的可信宿主和授权流程。网页插件使用[网页接口 v1](gemini-web.md)。

两种方式默认只读。授权本地写入后由宿主启动时加 `--allow-write`，工具调用仍需显式 `mode:"write"`。工具不能替换 cwd、路由、权限、SSH 主机或任务库。

| 工具 | 宿主要做的事 |
| --- | --- |
| `relay_health`、`relay_templates` | 核对版本与权限，列模板 |
| `relay_dispatch`、`relay_discuss` | 普通执行传 `requestKey,title,goal`，讨论传 `requestKey,title,question,position`。保存返回的 `id` |
| `relay_wait` | 传 `id` 等本轮结果，最长 18 秒。仍运行可再等 |
| `relay_inbox` | 无参取待处理快照，按 `nextOffset` 续页。传 `cursor` 等待变化。超时保留原游标 |
| `relay_inspect` | 传 `id,expectedNotice`，交付加 `review:true`，阻塞加 `acknowledge:true`。读完各类证据 |
| `relay_control` | 传 `id,action`。验收用 `accept`，补件用 `resume,resumeIntent:"followup"`，带当前 `expectedNotice` 及具体 `note`。核对中断用 `resumeIntent:"recover"` |

分页期间 `cursor` 变化则从第一页重读。长正文和补丁用 `relay_inspect` 单独传 `id,replyKey,replyOffset:0`，变更清单用 `id,filesKey,filesOffset:0`，保持键并沿 `nextOffset` 读到 null。证据不足保留待审。

### Node.js 和脚本

从本地安装的包导入 `codex-relay/entry`，或从解压目录导入 `./src/entry-client.mjs`。需要 Node.js 22.13 及以上。以下示例在当前项目读一次完整待处理快照。

```js
import { connectEntry } from 'codex-relay/entry'

const relay = connectEntry({ client: 'editor', session: 'project-42', cwd: process.cwd() })
try {
  const { id } = await relay.call('dispatch', {
    requestKey: 'scan-01', title: '检查测试', goal: '列出关键测试文件和依据'
  })
  console.log(id)
  console.log(await relay.call('wait', { id }))
  for await (const event of relay.events({ follow: false })) console.log(event)
} finally {
  relay.close()
}
```

`call(method, fields, signal)` 支持 `health,templates,dispatch,discuss,wait,events,inspect,control`。`events` 对应 MCP 的 `relay_inbox`。`relay.events({ signal })` 默认持续订阅，后台断开后退避重连。`AbortSignal` 或 `close()` 只停止等待。其他语言可调用 `relay dispatch --client editor --session project-42 --id-only …`，再用相同绑定的 `relay events --follow --json` 读 JSONL。

### 原会话唤醒

1. 派单前持久化绑定与 `requestKey`，响应后补齐任务 ID。发送结果不明就用同一键和原参数恢复。
2. 由宿主监听待处理回执。`review` 进入独立验收，`blocked` 补齐可核实资料，`waiting_user` 等本人答复。空快照、后台心跳、进度和等待超时都不唤醒模型。
3. 按 `(id, noticeId, status)` 去重，把事件路由给最初的对话。原会话不可用时保留待送记录，恢复后再投递。宿主确认收到后才记为已送达。读取事件不会消费回执。处理前再核对当前状态和通知 ID。
4. 通用接口负责派单、原路由定位和可恢复收件。是否自动打开会话、触发下一轮或在用户离线时运行验收，由宿主的回调或插件决定。仅安装一个 MCP 工具不会为第三方应用增加这些能力。

设计采用 [MCP 传输约定](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)，借鉴 [A2A 的任务与上下文标识](https://a2a-protocol.org/latest/specification/)、[BullMQ 的共享并发上限](https://docs.bullmq.io/guide/queues/global-concurrency) 和 [Temporal 的独立执行进程](https://docs.temporal.io/workers)。实现沿用本机 SQLite 和现有用户服务，无需另装队列服务。
