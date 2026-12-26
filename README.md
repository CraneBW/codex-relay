# Codex 调度台

[English](README.en.md)

可从终端、Codex 桌面版或 Antigravity 发起任务。在 Antigravity 对话里描述目标、补充信息、询问进度或叫停任务。反重力自行选择执行模型、邀请 Astra 讨论、处理阻塞，并在原对话给出验收结果。Codex 在选定执行机的工作目录执行。Codex 交付或遇阻时，插件向原对话发送事件。平时可以继续聊天、切换项目或关闭任务面板。

**0.6.0** 集中管理同一用户在本机的 64 个执行名额和新工作树。执行任务与讨论使用空白新线程，按需用 `channel` 交换证据。终端可直接派单和读取全文。新应用可通过 MCP、Node.js 或命令行接入，详见[入口接入指南](docs/entrypoints.md)。

**0.5.0** 将执行后台和对话通知分开。系统托管生效时，退出反重力或 DSH 后，已派任务仍由用户服务执行。原会话恢复后再送回积压事件。若执行机或工作进程也中断，先核对原轮结果和已有变更，再决定剩余步骤。

[后台和故障恢复](docs/resilience.md) · [安装与升级](docs/release.md) · [派单与验收示例](skills/codex-playbook/SKILL.md) · [Gemini 桌面配置](integrations/gemini/README.md) · [网页插件协议](docs/gemini-web.md) · [性能](docs/relay-efficiency.md) · [故障实测](docs/relay-incidents.md)

## Mac 实拍演示

在 Antigravity 对话里把「购物车总价漏算商品数量」交给 Codex。它只改了 `pricing.py` 的一行，让总价按单价乘以数量累加。修复前有 1 项测试失败，修改后 3 项全部通过。侧栏可以查看实际命令、输出和退出码，执行结束后结果回到原对话验收。

<p>
  <img src="docs/demo/01-cover.png" width="400" alt="Codex 调度台实拍封面，购物车修复通过三项测试">
  <img src="docs/demo/02-dispatch.png" width="400" alt="Antigravity 在原对话中收到修复请求并派单给 Codex">
</p>
<p>
  <img src="docs/demo/03-tests.png" width="400" alt="调度台侧栏显示三项测试通过以及命令退出码 0">
  <img src="docs/demo/04-completion.png" width="400" alt="原对话展示代码改动与测试核对，附安装命令">
</p>

## 安装

适用 Linux 和 macOS。反重力入口需要 Antigravity 桌面应用、已登录的 Codex CLI，以及 Node.js 22.13 或更高版本。使用 Astra 6.3 时，请确保执行机上的 Codex CLI 已支持 `gpt-6.3-astra`。在 macOS 上，插件也会从 `/opt/homebrew/bin` 和 `/usr/local/bin` 查找 Node.js 和 Codex CLI。发布包包含编译好的 MCP 服务与面板。解压后进入 `codex-relay` 目录，运行

```sh
node scripts/install.mjs
```

安装器校验所有运行入口，在暂存目录验证完整构建，然后在后台停止时切换 `~/.gemini/config/plugins/codex-relay/` 并启用 `codex-relay/events`。修改配置前会备份 `config.json`，保留非插件管理的文件。发现被用户编辑的受管文件时会提示具体路径。安装回执包含版本、构建 ID，正式打包的干净提交还记录 Git 提交号。若显示等待激活，打开项目或重启后台后，使用 `relay_health` 对照磁盘回执。可用 `node scripts/install.mjs --rollback` 恢复上一份插件文件。

打开反重力项目，直接说“修复登录测试，跑通后告诉我”。在侧面板的 **＋ → 插件 → Codex 任务** 打开面板，也可以在对话中说“打开 Codex 任务面板”。如果安装前应用已经打开且尚未发现新组件，重新打开桌面应用。应用管理对话通知连接，独立执行端由 launchd 或 systemd 用户服务管理。自定义套接字、缺少可信通道或无法使用服务管理器时，检查实际运行模式。[插件开发文档](https://antigravity.google/docs/build-plugins/) · [后台组件文档](https://antigravity.google/docs/sidecars)

## DeepSeek Harness（DSH）

在 DSH Web 中也可以直接说「把当前项目的登录测试派给 Codex，核对通过后告诉我」。DSH 使用自己的 Relay 任务库。派单回执带任务 ID，完成或阻塞会唤醒原 DSH 对话。对话正在运行时，通知进入该轮的下一个模型步骤。用 `relay_inspect` 核对结果，再用 `relay_control` 验收、取消或续跑。新单在目标机的 Codex 原生列表中显示为 `DSH派出_MM_DD_HH_主题`，续跑沿用原生会话和标题。

在目标机解压 Relay 发行包，用以下命令安装到 DSH 的 Web profile。将路径换成解压所得的 `codex-relay` 目录。

```sh
dsh plugin --profile web add link:/absolute/path/to/codex-relay
dsh web
```

在左侧栏底部或项目对话顶部点击 **Codex 任务**，可打开与反重力共用的只读调度台，查看任务、进度、交付、Diff、依赖图和统计。插件会自动向 DSH 注入使用说明。派单、续跑与验收在发起任务的对话中进行。DSH 需要能找到已登录的 Codex CLI。默认在当前对话的项目目录执行。派到 SSH 主机时，给出已配置的别名和目标机上的绝对目录。此前通过绝对路径临时加载 Relay 的用户，安装后从 Web profile 的 `cordis.patch.yml` 移除旧的 `codex-relay` 插入条目。

换会话后，在新对话说「查看之前派出去的任务」即可接管同一项目里原对话的未结束任务。如果有多个候选，按提示点名。也可以明确接管指定任务。接管后，查询、验收、续跑和待投递通知由新对话接手。

在可写 DSH 会话中，可明确授权可写任务使用 `permission: 'full'`。派单和续跑都支持，续跑时传 `permission: 'default'` 可恢复默认沙盒与审批。只读会话和只读任务仍使用只读权限。

任务数据默认存放在 `$DSH_HOME/codex-relay`（通常是 `~/.dsh/codex-relay`）。多个 DSH 宿主进程分别使用任务库时，可在插件行的 `config.stateDir` 指定各自的绝对目录。默认优先使用独立执行服务。托管成功后，退出 DSH 不打断本机任务。下一次使用同一任务库时，原对话继续接收待办。DSH 直接提供编码派单和验收，Astra 讨论请用支持讨论的入口。

## 终端和 Gemini

在固定的发行目录执行 `node scripts/install-cli.mjs`。它安装用户级终端后台和 `~/.local/bin/relay`。需要 Node.js 22.13+ 和已登录的 Codex CLI。可用 `--bin` 指定命令目录，`--codex` 指定 Codex 路径。终端使用独立的收件箱，按本机目录的真实路径区分项目。在另一个目录操作同一项目时，每条命令都传 `-C /项目绝对路径`。

在支持本地终端的 Gemini 对话中选中项目，要求 Gemini 在该目录运行下面的命令。默认只读，明确允许写入时加 `--write`。

```sh
relay gemini "核对这个项目的构建步骤，列出具体依据"
relay gemini --write --worktree "修复失败的测试并说明如何复现"
relay gemini --position "可能是边界条件" "请分析另一种解释"
```

`relay gemini` 默认等待 300 秒。执行端交付后它打开本轮审核，遇阻则接收阻塞，把目标、证据和下一步操作交给调用命令的 Gemini。由 Gemini 独立检查，再决定验收、退回或向用户提问。回复较长时，按 `readPages` 分段读取，保持全文键不变，沿 `nextOffset` 读到 `null`。仅 `done` 表示验收完成。命令超时或中断后任务继续，执行 `relay gemini --watch ID` 接回。`relay inbox` 列出当前目录待处理的事件。普通终端直接返回结果。要让 Gemini 自动回到原对话，使用下面的适配器。

- **Arch Gemini**　在选中目录直接说“派单”。共享 MCP 中的 `relay_gemini` 配合原对话 `gw-` 标识，`arch_media` 直接访问用户授权的已挂载存储卡。
- **Mac Gemini**　连接本地 Tasks，启用 `arch-relay-sd`（Arch 派单与 SD 卡）技能，直接说“派单”。任务箱沿用 `rm-` 和本机已登记的 Arch 目标，默认只读，离线项目固定 Sol。助手在新的阻塞或待审事件出现时唤醒原对话。8 秒检查本身不发送消息。
- **Gemini 网页**　提供 v1 适配接口与只读开发样例。扩展负责本机消息通道、项目选择和原对话绑定。它使用独立的 `rw-` 键，与桌面 MCP 并存。

直接在终端用 `relay run --raw "任务"` 等回传，用 `relay watch ID` 跟进，用 `relay events --follow --json` 接收本目录待处理事件。`relay ps` 看全局并发与任务，`relay worktrees --check` 查副本和归档。以下为一笔派单的常用流程。

```sh
relay dispatch --key inspect-1 --wait "读完说明并总结运行条件"
relay reply ID
relay reply ID --wait "补充检查依赖版本和冲突"
relay review ID --diff
relay accept ID --notice 事件ID "写明你实际检查的内容、结果和结论"
```

`relay --help` 列出模板、依赖、讨论、恢复、取消和 JSON 输出等选项。长正文可用 `relay dispatch --key inspect-1 --wait - < task.txt`，讨论验收可用 `relay accept ID --notice 事件ID - < review.txt`。用 `-` 时按 UTF-8 读到输入结束，再校验长度。上游程序写完要关闭输入管道。传 `--key` 可在终端中断后安全重试同一派单。任务数据库位于 `~/.local/state/codex-relay-cli`。

`relay read ID --key REPLY_KEY --offset 0` 读取正文或补丁。`relay files ID --key FILES_KEY --offset 0` 读取变更清单，`--all` 连续输出清单 JSONL。每页用返回的 `nextOffset` 直到 null。`reconciliation` 表示必须先检查原轮和真实写入。用 `relay recover ID --wait` 核对，有新证据时用当前事件回复具体剩余工作。

## Codex 桌面版

工作目录默认取当前对话目录。对话挂载的其他目录可传绝对路径 `cwd`。若项目中有嵌套仓库，桌面还支持 `$CODEX_HOME/worktrees/<编号>/<项目>` 下经 Git 双向登记的工作树及其子目录。在已有工作树执行时省略 `worktree`。`worktree: true` 会另建副本，默认验收合入。仅挂载仓库子目录时，仍限该工作树内对应子目录。


Mac 官方客户端和 Linux Community 的本地项目对话都支持 `relay_dispatch`、`relay_discuss`、`relay_wait`、核对、续跑、验收与面板。安装或更新后，在 Codex 设置的钩子页面或 CLI 的 `/hooks` 中审核 Codex Relay 的钩子。派单指定 `model: 'gpt-6.3-astra'` 即可使用 Astra 6.3。讨论默认 Astra 6.3 / `max`，可以指定 `effort`，追问时沿用原任务 ID，省略档位时沿用上一轮。讨论固定只读，规划模式仅可发起本机只读任务。

### macOS 官方客户端

将发行包解压到固定目录，用桌面应用及其内置的 Codex 路径安装。例如

```sh
app=/Applications/ChatGPT.app
node scripts/install-codex-desktop.mjs --panel --macos-app "$app" \
  --codex "$app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
```

安装器为当前 `CODEX_HOME` 注册用户级 LaunchAgent。正常打开桌面应用时，当前对话可用 `relay_wait(id)` 等待任务，后台钩子在对话继续时送回回执。要在空闲时自动唤醒原对话，完全退出桌面应用后用 `~/Applications/Codex Relay.app` 启动。此入口只为本次启动配置共享 App Server，保留官方应用和系统环境。切换入口前，先等当前工作结束。

### ChatGPT Community（Linux）

在 Arch 解压发行包到固定目录，用桌面版附带的 Codex 安装本地插件。安装器使用当前 `CODEX_HOME`，并为该配置启动独立的 user systemd 后台。

```sh
node scripts/install-codex-desktop.mjs --codex /opt/codex-desktop/resources/codex --panel --community
```

在 ChatGPT Community 的 **Codex** 本地项目对话里启用 Codex Relay 插件钩子，然后说「派给 Codex CLI，只读检查当前项目」。任务绑定发起对话，按 `Codex桌面派出_MM_DD_HH_主题` 命名。指定 SSH 别名和目标机绝对目录即可跨机派单。追问时用原任务 ID 续跑。说「打开 Codex 任务面板」调用 `relay_board`，桌面版本需支持 MCP Apps。

使用应用菜单启动 Community，Relay 后台会通过仅当前用户可用的 Unix 套接字连接桌面的 App Server。交付和阻塞直接进入原对话模型。空闲时自动开始一轮，忙时进入正在运行的那一轮。当前轮依赖某张单的结果时，可用 `relay_wait(id)` 等事件，单次最多 18 秒。关闭应用期间通知保留，重开后沿原对话投递。CLI 的钩子信任入口为 `/hooks`，桌面端可在设置里的钩子页面审核。

两个桌面安装器都随插件安装 `codex-playbook`。当前插件受管副本会在更新时同步。宿主已加载的旧工具定义和技能需要重载后生效。通过 `relay_health` 对照当前 MCP、执行端与安装的 buildId，查看 `skills/list` 确认实际加载的技能。

## 本机与 SSH 派单

在本机反重力说「把当前项目的登录测试派给本机 Codex」。插件可从当前项目推断目录。本机 `host` 可省略，也可写 `local`。

从 Mac 说「派给 Arch，在 Arch 的项目目录下核对实验结果」。执行端使用发起机 SSH 配置里的别名和目标机的绝对目录，例如 `relay_dispatch(host: 'arch', cwd: '/path/to/project', ...)`。反向派单在 Arch 的 SSH 配置里使用 Mac 的别名。两端各自通过 SSH 免交互登录，Codex CLI、登录、依赖和产物均在目标机。共享写任务在目标机器上按 Unix 用户和实际目录互斥，适用于多个 SSH 别名、本机和远端同时派单，以及目录与子目录重叠的情况。写任务的目标端也需要 Node.js 22.13 或以上版本。独立 Git worktree 适用于本机派单。首次升级应先等旧版派出的共享写任务结束，因为旧 worker 使用各自的本地写锁。

新单在目标机 Codex 原生列表中按 `反重力派出_MM_DD_HH_主题` 命名，时间取发起端登记时的本地时间。使用任务 ID 调用 `resume` 续跑，已验收的任务也可继续。执行中用 `steer` 补充材料。执行机、实际绝对目录和 Codex 线程 ID 随任务保留。结果回到发起对话，交付路径按 `主机:路径` 阅读。本机与 SSH 重连均可用 `resumeIntent: 'recover'` 核对原轮次。如果还要执行一条新要求，使用 `resumeIntent: 'followup'` 并在 `note` 中写出要求。

## Astra 6.3 持续模式

在对话中说「用 Astra 6.3 持续模式，只读审查这次改动」。也可以在任务面板打开**模板**，勾选「在派单短句中指定 Astra 6.3 持续模式」，复制短句后发给原对话。重新打开模板时选项恢复关闭。面板支持搜索「持续模式」和 `persistent`。

- 派单、只读讨论或续跑时传 `effort: 'persistent'` 即可。Relay 自动选择 `gpt-6.3-astra`，优先于难度、模板和上一轮的默认模型。显式指定其他模型时会提示冲突。
- 续跑保留原会话。省略档位和难度会沿用持续模式，改用 `effort: 'max'` 可退出。旧版 Astra 6.2 讨论也可通过指定 `persistent` 在原会话切换到 6.3。
- 新派单默认仍为 Sol / `high`，新讨论默认仍为 Astra 6.3 / `max`。持续模式使用 Codex 原生思考档位，权限、超时和验收规则保持不变。需要原生 `/goal` 时单独传 `goalMode: true`。

## 长结果与补丁

正文长度按 UTF-16 单元计算。执行目标最多 24000，普通控制备注 10000。讨论首轮问题、立场、材料分别最多 6000、7000、10000，讨论追问、交接和验收单笔 64000。批量验收每笔 3500，至多 10 笔。超限会明确拒绝，较长的单笔备注请单独提交。

改动超过 128 项时，`changedFilesPreview` 提示当前清单是预览。用 `relay_inspect` 带原 id、`filesKey`、`filesOffset=0` 独立分页。检查 `changedFilesTotal`，沿 `nextOffset` 读完。面板可在改动清单中翻页。

普通派单和 Astra 讨论都保留原始回复。正文超过 4,000 字符时会另存 Markdown，普通派单位于发起端 Relay 数据目录的 execution-replies 文件夹。常规回执超过 8,000 字符时只展示预览。读完 result.replyFile 或对原任务调用 relay_inspect，传入 replyKey=result.replyKey 和 replyOffset=0，按 nextOffset 继续读取直到返回 null。

补丁全文留在 SQLite。大补丁及工作树复核增量会返回分页键 diffReplyKey 和 worktreeReviewDelta.diffReplyKey，分别作为 replyKey 读取。版本变化时旧键失效，需重新核对。旧版已经丢失的原文需回到执行机核对。面板可直接展开当前补丁。

上游文字材料超过 12,000 字符，或目标含上游材料和标记超出原生 /goal 的 4,000 字符预算时，Relay 在执行机建立当前用户专用的临时文件，给出读取路径，任务轮次结束时清理。文件交付失败时报告阻塞。长任务仍受无活动及命令停滞超时控制。

## 任务如何流转

- 明确要求 Codex 使用 `/goal` 时，派单传 `goalMode: true`，在 `goal` 写目标和通过条件。Relay 在实际执行机的 Codex 原生会话创建目标，跟踪自动续轮，最后把结果发回负责对话验收。续跑沿用原会话。原生目标的 4000 单元预算包含标记和上游材料，超出时自动引用完整材料文件。

- CLI 执行会话收到任务目标、约束、通过条件和必要证据。续跑复用同一会话，只传本轮新增要求。模板里的测试要求仍会传给执行端。
- 普通只读派单已明确指定小型文本输入时，可传 `inputFiles: ['相对路径']`。最多 3 个文件，每个最多 4 KiB。目标机在首轮用只读沙盒获取快照，并作为任务数据交给 Codex。跳过符号链接和不符合条件的文件。预读不可用时，Codex 按原任务读取。需要最新内容时仍可重新读取。
- 验收和阻塞处理由负责对话完成。通知只带任务、当前事件、核对入口和远端位置，详情按需查询。讨论审核指南等到主对话开始审核才读取。Relay 会过滤夹带在派单或续跑中的带标记宿主指令，并在本机和 SSH 启动的执行进程中停用桌面 Relay 宿主插件。
- 升级后继续使用原生会话 ID。旧版已经写入原生记录的内容会随历史保留。执行端按当前任务职责交付，验收仍由负责对话完成。
- 反重力按任务选择默认模型和思考等级。简单修改用 `simple`（`gpt-6-luna` / `low`），实际点击、填表或截图验收等浏览器操作用 `browser`（`gpt-6.1-terra` / `medium`），纯前端代码修改按开发难度选档。常规开发和调试用 `standard`（`gpt-6.2-sol` / `high`），也是省略 `difficulty` 时的默认值。困难任务用 `hard`（Sol / `xhigh`），极高难度或错误代价高用 `exceptional`（Sol / `max`）。
- `relay_dispatch` 支持独立指定 `model` 和 `effort`，除持续模式自动选用 Astra 6.3 外，省略的参数按难度取默认值。例如只指定 `effort: low` 时，默认仍用 Sol。编码任务 `resume` 时也可以独立指定两项。给出 `difficulty` 时，省略的参数按新难度取默认值。省略 `difficulty` 时，省略的参数沿用上一轮。派单或续跑选 Astra 6.3 时传 `model: 'gpt-6.3-astra'`。可用档位为 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`、`persistent`。Relay 也保留 `gpt-6.2-astra`。Terra 最高 `ultra`，Luna、Sol 和 Astra 6.2 最高 `max`。
- 同目录只读任务可以并发，包括 Astra 讨论。工作目录互不包含的写任务也可并发。默认同一目录或上下级目录的共享写任务排队，面板展示排队原因及占锁任务。
- Git 仓库内的 `relay_dispatch(mode: 'write', worktree: true)` 使用启动时 HEAD 建立独立工作树，同目录写任务可并发。待验收详情展示相对起始提交的 Diff。默认 `accept` 将任务结果以一个提交合入派单分支，并将任务副本移入保留目录。如果副本中有被 Git 忽略的文件、仅存在于暂存区的版本等独有数据，Relay 会保留原路径。可在任务详情中查看位置。冲突或会被覆盖的本地改动会阻止合并，并返回涉及文件和工作树路径供反重力处理。使用 `accept(mergeStrategy: 'skip')` 可只验收，副本保留至过期清理。交付会记录被审阅的 Git 树和派单分支。验收前切换分支，或修改任务副本，都需要处理面板提示后再验收。对耗时合并可传 `waitForMerge: false`，随后查询同一任务。自动合并需要 Git 2.38 或更新版本。
- 同一用户在本机共用 64 个名额。`CODEX_RELAY_MAX_CONCURRENT` 可为单个后台设置更低的正整数上限。等待名额时 `waitInfo.kind` 为 `concurrency`。释放后自动调度。各后台仍保留自己的任务、回执和控制权。
- 新派单与讨论不自动载入主对话、AGENTS.md、个人技能和记忆，必要约束要写入任务。续答保留原任务历史。给同一对话的任务指定相同 `channel` 才开启 `relay_peer`。用 `relay_inspect` 单传 `id` 和 `messagesAfter:0` 或 `relay messages ID --all` 查看收发记录。
- `relay_dispatch` 和 `relay_discuss` 可以用同一对话内的 `graphId` 组成任务依赖图。`graphTitle` 设置任务群标题，`nodeLabel` 设置节点短名。先派独立节点，再以任务 UUID 或 `requestKey` 填写下游的 `dependsOn`。上游进入 `review` 后由反重力逐项验收，全部 `accept` 后下游自动参与调度。首次启动时会收到已验收上游的结论、证据与验收备注，讨论上游还会传递分歧与限制和已有的子代理交接纪要。单条结论、证据和验收备注分别最多传递 1200、1600 和 1000 字符，上游上下文合计最多 12000 字符。
- `relay_control(action: 'cancel')` 默认只取消指定任务。传 `cascade: true` 会一并取消同一对话内仍处于 `queued` 的直接和间接下游，并记录取消原因。已结束的任务也可作为级联起点。
- 用 `relay_discuss` 提供具体问题、初步判断和可核对的材料。新讨论默认 **Astra 6.3 / `max`**，优先使用 `max`。首轮可传 `effort` 换档。追问用 `relay_control(action: 'resume', effort: 'high', ...)`，省略模型和档位时沿用上一轮。旧讨论默认保留 Astra 6.2，显式传 `model: 'gpt-6.3-astra'` 可在原会话升级。讨论始终只读，交回后由原主对话审核。
- Relay 完整保存每轮 Astra 的结论、证据、分歧和后续建议。单笔讨论的追问、交接和验收 `note` 最多 64,000 字符。超过 4,000 字符的回复按轮写入发起端 Relay 数据目录的 `discussion-replies/`，随任务过期清理。即使通过 SSH 讨论，也不会改动被讨论的项目。
- 超过 8,000 字符时，常规回执用 `result.previewOnly` 标出预览。请先按 `result.replyFile` 读取 Markdown。文件不可用时，调用 `relay_inspect`，传入原任务 `id`、`replyKey` 和 `replyOffset: 0`，继续用同一键和返回的 `nextOffset` 读取，直到它为 `null`。偏移量按 UTF-16 计算，每段最多 3,000 个单位。查询历史轮次用相应回复的 `messageKey` 作为 `replyKey`。面板和显式 `include: ["discussion"]` 保留原文。
- 若旧版回执已截断，可在执行机运行 `python3 scripts/export-discussion.py <原生线程ID或JSONL路径> -o 回复.md`，从本地 Codex 会话记录导出已保存的完整回复。此命令只读取指定记录，要求输出文件尚不存在。
- 面板的任务列表、依赖图和详情头部都显示当前模型、思考等级和会话权限，续跑调整后随状态刷新。完全开放、免审批和严格审批均有文字标识。详情可查看目标、目录和当前步骤。「执行记录」可查看最近 5 条命令的状态、退出码和输出片段。详情字段 `commands` 按执行顺序返回，`command` 仍指向最新命令。
- 有任务群时，面板按依赖层级绘制节点和箭头，可切换任务群并点击任意节点查看详情。图外占锁任务通过写锁等待连线接入。任务头部的群徽章可打开对应依赖图，详情中的前置任务和后续任务可直接跳转。
- 一次命令失败会记入进度。当 Codex 明确报告无法推进、请求宿主介入，或执行轮次异常结束时，插件唤醒反重力。它可以给 Codex 一条新线索，也可以先接手工作目录解决问题，再把结论交还原会话。
- 超时中断会转为 `blocked`，保留最近输出并通知主对话。写锁释放以目标端确认的状态为准。
- Codex 报告交付后，反重力收到事件并核对文件和验证结果。只有新线索耗尽、需要用户决策或需要用户提供信息时，反重力才在原对话里提问。
- 受管执行后台独立于对话。应用退出后任务继续，待发回执保留到原通道恢复。若执行后台、机器或 SSH 连接中断，先检查原会话和实际写入。出现 `reconciliation` 时先核对现场，再明确续跑剩余步骤。宿主内运行模式随宿主退出。

## 面板筛选

`relay_board` 打开面板。`relay_board_changes` 的 `filter` 支持 `all`（默认）、`active`（执行中或排队）、`attention`（待验收或待处理）和 `done`。`query` 忽略大小写，多个空白分隔的关键词须同时命中任务标识、标题、节点、任务群、模型与等级、目录、权限或状态。`workspace` 匹配该目录及其子目录。面板在有多个任务工作目录时显示工作区下拉框。

`filteredTotal` 返回分页前的匹配数，`total` 始终返回全量任务数，`workspaces` 返回去重排序的工作目录。`includeGraphs` 默认 `true`，完整依赖图独立于列表筛选和分页。图折叠时面板传 `includeGraphs: false`，此时 `graphs` 为空数组，`hasGraphs` 仍表示是否有任务群。

## 面板统计、验收与派单

- **用量统计**。任务头部显示已有的执行耗时和总 token。「详细信息」及讨论的「详情与过程」显示输入、缓存命中和写入、输出、推理 token，以及各模型的用量和耗时。上下文窗口占比按累计 token 除以最近上报的窗口容量计算，表示累计用量相对于容量的比例。顶部「统计」读取 `board.stats.global` 和 `board.stats.filtered`，可按模型对照耗时和用量、按难度查看任务分布，统计覆盖分页前的全部匹配任务。依赖图头部显示所选任务群的统计。
- **变更 Diff**。待验收和已完成任务的「概览」显示改动文件数及增删行数，点「查看变更 Diff」进入文件清单和着色补丁。每个文件可展开、折叠、复制或独立阅读。面板会提示 `diffTruncated`，Diff 正文最多保留 131,072 字符。
- **独立 Worktree**。列表、任务头部和依赖图的徽章表示该任务使用 `worktree: true`。「详细信息」显示分支、路径、起始提交和合并状态。合并受阻时，「概览」显示错误及涉及文件，便于反重力处理后重新验收。新工作树统一保存在 `~/.local/state/codex-relay-hub/worktrees/`，旧工作树留在原位。
- **超时诊断**。阻塞任务的「概览」显示无活动超时、命令无输出卡死或总耗时超时，以及阈值和已保留输出。派单和 `resume` 支持毫秒参数 `idleTimeoutMs`、`commandTimeoutMs` 和 `timeoutMs`。前两项默认取 `CODEX_RELAY_TURN_IDLE_MS`（30 分钟）和 `CODEX_RELAY_COMMAND_IDLE_MS`（10 分钟），设为 `0` 关闭对应检测。`timeoutMs` 为正整数，省略时沿用任务曾设的单轮上限，新任务默认无上限。
- **任务模板**。点顶部「模板」复制短句到对话，例如「用 code-review 模板审查 src/」。内置 `fix-tests`、`add-tests`、`code-review` 和 `bugfix`。用 `relay_templates` 查询预设，用 `relay_dispatch(template, target)` 指定预设及可选任务范围。自定义或覆盖预设可写入 `~/.gemini/config/codex-relay-templates.json`。非空环境变量 `CODEX_RELAY_TEMPLATES` 优先读取，值为带 `id` 的 JSON 对象数组或以模板 ID 为键的对象。用相同 ID 覆盖内置字段。新模板提供 `name` 和 `goal`，也可设置 `title`、`description`、`promptHint`、默认派单参数，以及字符串数组 `aliases` 和 `acceptanceCriteria`。

## 委托讨论与主对话审核

1. 主对话用 `relay_discuss(delegate: 'subagent', ...)` 登记目标、背景、约束和交付要求。给一个直系 `self` 子代理任务 ID，等待它 `claim`。也可用 `delegateOrigin` 绑定已就绪的直系子代理。
2. 子代理与 Astra 讨论，用 `resume` 在原会话追问。完成时用 `handover` 写结论、依据和分歧。插件通知发起派单的主对话。
3. 主对话开始审核时调用 `relay_inspect(id, review: true)`，可带当前 `expectedNotice`。只在这一调用中读取专用提示词。默认文本在 `src/discussion-review.md`。放置 `~/.gemini/config/codex-relay-review.md` 可定制，保存后下一次审核读取新内容。
4. 用 `accept` 写独立结论。需要追问时用 `resume` 传具体问题和所需证据。加 `delegate: 'subagent'` 后由直系子代理重新 `claim`，Astra 会话沿用原 ID。

`relay_inspect` 指定 `id` 或 `relay_board_changes` 指定 `selected` 时，详情默认返回最近 8 条发言。`discussionLimit` 可设置为 1–100，`discussionOffset` 从最新发言向前跳过指定条数，每页按时间正序展示。例如，`discussionLimit: 8`、`discussionOffset: 8` 读取倒数第二页。`discussionTotal` 是总条数，`discussionTruncated` 表示该页之前仍有更早发言。

## 会话权限

反重力可在 `relay_dispatch` 派发编码任务，或在 `relay_control` 的 `resume` 续跑时，显式选择 `permission`。

| 预设 | 沙盒模式 | 审批策略 | 使用时机 |
| --- | --- | --- | --- |
| `default` | `read` 用 `read-only`，`write` 用 `workspace-write` | `on-request` 按需审批 | 日常任务，首次派单省略权限时使用 |
| `auto` | 同 `default` | `never` 免审批 | 用户已授权免审批，且操作可在所选沙盒内完成 |
| `full`（完全开放权限） | `danger-full-access` | `never` 免审批 | 用户明确授权解除沙盒与免审批 |

本机和 SSH 派单默认允许联网，续跑沿用这一设置。`read-only` 仍限制文件写入，`workspace-write` 保留执行机配置的写入范围。可独立覆盖 `sandbox` 或 `approvalPolicy`。`danger-full-access` 移除 Codex 沙盒限制。`on-request` 允许按需申请审批，`untrusted` 对非可信命令请求审批，`never` 禁止发起审批并遵循所选沙盒。`mode: read` 只允许 `read-only`，禁止 `full`。目录写锁按任务的 `mode` 和工作目录调度。Astra 讨论及追问固定为 `default`（`read-only` + `on-request`）。

续跑时传入 `permission`，省略的沙盒或审批项按新预设选择。省略 `permission` 时，逐项沿用上一轮。`requestKey` 重试按首次派单的权限组合核对，变更首次权限时需要新的 `requestKey`。发生 `requestApproval` 且操作超出现有授权时，反重力先用 `ask_user` 标记等待并在原对话征求确认，禁止静默切换到 `full`。

面板「详细信息」显示完整的沙盒模式和审批策略、累计执行耗时和 Codex 轮次数。`relay_inspect` 和 `relay_board_changes` 返回 `permission`、`sandbox` 和 `approvalPolicy`。`permission: custom` 表示实际组合不同于该任务模式的三个预设。耗时从连接 Codex 到执行结束，排队和待验收时间不计入。异常退出时计至最后一次持久化记录，旧任务的历史数据从启用计量后开始累计。

## 本地数据与事件

SQLite 的 `tasks.sqlite` 位于 Antigravity 分配给该后台组件的持久化数据目录，通常为 `~/.gemini/antigravity/sidecar_data/codex-relay/events/data/`。数据库存放任务、原对话 ID、Codex 会话 ID、队列、当前状态、近期活动和待投递事件。项目文件保存在派单工作目录。Codex 本身管理其会话历史。[Google 后台组件数据目录](https://antigravity.google/docs/sidecars) · [Codex App Server](https://developers.openai.com/codex/app-server)

Linux 上的反重力桌面和 SSH 后台可以共用一份任务队列。派单时记录负责对话和它所在后台，后台身份按应用数据目录与连接方式识别。通知只由该后台的发送端投递，离线时留在队列，后台恢复后重试。显式接管同时转移收件对话和后台。升级启动时自动修复能从安装记录识别的旧地址，保留原收件对话和通知事件。地址缺失或无法识别时，负责的原对话可以用当前事件开始验收或处理阻塞，修复同类后台的回传地址。

任务转入“等待反重力”或“等待验收”时，状态和通知一起提交到 SQLite。省略 `notifyGroup` 或传 `null` 的任务通过 `agentapi send-message` 独立异步回传，按到达的事件逐项验收。同一对话中填相同 `notifyGroup` 的任务合并回传短窗口内已就绪的结果，晚完成的任务随后送达。后台组件最多同时投递 4 条通知，每个对话最多可同时收到 2 条。失败后退避重试，主对话默认最多尝试 12 次，可通过环境变量 `CODEX_RELAY_NOTICE_MAX_ATTEMPTS` 设置。达到上限后任务的 `delivery` 为 `failed`，详情保留错误及活动记录。已失效的通知记录会被清理。极端情况下，宿主已收件但插件尚未来得及记录回执，重开会重送同一个事件 ID。接收方按事件 ID 和任务当前状态核对。外部命令的副作用由续跑时的现场检查确认。

待验收、阻塞和 Astra 子代理回报按同一事件 ID 提醒。负责对话打开结果后有 15 分钟处理时间，可用 `CODEX_RELAY_HANDOFF_LEASE_MS` 调整。再次用 `review: true` 或 `acknowledge: true` 核对该事件会续期。对话报错、空闲或处理期限届满时，Relay 再次提示继续核对。配额错误附有重置时间时，提醒排在重置之后。重启沿用已保存的期限。用户指定亲自验收时，在审核调用中传入 `waitForUser: true` 和当前 `expectedNotice` 暂停催办；用户确认后可沿用原事件验收，或用 `waitForUser: false` 恢复核对。

编码结果由原对话调用 `relay_inspect(id, review: true, expectedNotice)` 开始核对。阻塞或子代理收到 Astra 回报时，负责的对话用 `relay_inspect(id, acknowledge: true, expectedNotice)` 开始处理。默认返回结论、证据、变更文件和末条命令状态。用 `include` 按需读取 `goal`、`diff`、`activity`、`discussion`，或用 `["full"]` 读取完整详情。验收需要在 `relay_control(action: 'accept')` 提交同一事件 ID 和实际核对依据。续跑可更换 `notifyGroup`，传 `null` 时本轮独立回传。

对话中的派单回执带任务 ID、执行地点、原生会话名称和有效权限。验收完成回执带任务状态和工作树合入信息。需要交付证据或过程时，用 `relay_inspect` 查看原任务。

同批回传可用 `relay_inspect(items)` 打开审核。逐笔核对后，用 `relay_control(action: 'accept', items)` 提交至多十笔，各自填写 `id`、`expectedNotice` 和 `note`，批量每笔说明最多 3,500 字符。返回值逐项显示状态或错误。工作树合并在后台执行，状态为 `done` 时验收完成。

更换反重力账号后，在同一调度台的项目里打开新对话并发送「查看之前派出去的任务」。Relay 能唯一确认原会话时，新对话立即接管这条会话的全部未结束任务。需要选择原会话时，按提示回复「接手『[标题]』」，用最近任务的标题选一次。

后续结果发到新对话。执行中的任务继续在原主机、工作目录和 Codex 会话里运行，待验收或阻塞的结果沿用原事件 ID 转交。已结束的任务列为历史，仍可用 `relay_adopt(id)` 按用户明确指定的单笔任务接管。面板浏览和普通进度查询保持只读。

已结束（`done` 或 `cancelled`）且超过保留期的任务连同其讨论发言和通知记录，会在后台组件启动时和此后每 6 小时清理一次。保留期默认 30 天，通过环境变量 `CODEX_RELAY_RETENTION_DAYS` 设置，`0` 表示不清理。仍被未结束下游依赖的上游任务会保留，以便调度和上游上下文继续引用。目标锁或合并锁等待释放时保留任务。已合入但尚未成功归档的工作树及其任务也会保留，直到归档成功。正常归档和明确选择 skip 的副本仍按保留期清理。

面板使用 Antigravity 的 MCP Apps 侧栏接口。工作区和原对话由宿主钩子注入，后台组件通过仅本机当前用户可访问的 Unix 套接字与 MCP 服务通信。[MCP Apps 面板](https://antigravity.google/docs/mcp-apps/) · [宿主钩子](https://antigravity.google/docs/hooks)

### 备份与恢复

在安装目录或源码目录运行以下命令。`--data` 指向后台实际使用的数据目录。备份和恢复目的地应为新的路径。

```sh
npm run backup -- --data /path/to/relay-data --out /path/to/new-backup
npm run restore -- --from /path/to/new-backup --to /path/to/new-data --dry-run
```

去掉 `--dry-run` 后会写出验证过的数据库和留存的工作树。保留期内的验收归档也会恢复，包括暂存区和归档后写入的文件。恢复出的 Git 副本使用独立仓库。原目标分支、审核对象和中断操作的凭据可供核对，待合入内容要人工合入原仓库，再用 `mergeStrategy: "skip"` 验收。恢复前先核对备份中的活动任务、未合入改动、执行主机及线程清单。Codex 历史由原执行机管理，可用 `--check-history local` 或 `--check-history <SSH别名>` 核对引用。停止原后台后，再将恢复的数据目录用于派单。

## 从源码构建

```sh
npm ci
npm run build
```

MCP 服务与面板在 `dist/`。后台组件和 Codex 协议处理在 `sidecars/events/` 与 `src/`。反重力处理阻塞、验收和向用户提问的规则在 `rules/AGENTS.md`。

输入 `/codex-playbook` 查看随插件安装的中文提示词，涵盖编码派单、并行拆解与依赖图、阻塞交接、实验设计、结果复核、方案比较和同一会话追问。[提示词全文](skills/codex-playbook/SKILL.md)

运行 `npm run doctor` 检查 Node.js、Codex CLI、agentapi、构建清单、后台套接字和锁，以及 SQLite 可读性和各表行数。Antigravity 启动后台组件时会提供 `agentapi`，普通终端找不到它时诊断会显示提示。后台尚未启动或数据库尚未创建时也会显示警告。诊断同时显示数据库大小，以及超过保留期、可以清理的已结束任务数。

运行 `npm run doctor -- --fix` 修复可安全处理的问题：构建清单不符且源码目录装有开发依赖时重新构建 `dist/`；后台组件未运行时删除残留的套接字文件；后台组件未运行时清理超过保留期的已结束任务并压缩数据库。后台组件运行中时不改动数据，由它自行定期清理。

运行 `npm test` 执行单元测试、模拟回归和 Gemini 适配测试，覆盖面板、安装升级、派单续跑、依赖图、通知及恢复。单元测试另外直接覆盖调度器（写锁、并发上限、依赖图、状态机、讨论规则、恢复）、存储（持久化、排队原因、筛选、保留期清理）、模型与权限解析、诊断修复和发布打包。只运行单元测试可用 `npm run test:unit`。测试使用临时目录与可控的 Codex 进程。运行 `python3 -B tests/probe.py` 或 `python3 -B tests/discussion.py` 会分别调用真实编码模型或 Astra 6.3，使用本机 Codex 账户，并把测试通知送到临时接收器。

完整实测命令、故障注入范围和样本口径见 [可靠性说明](docs/resilience.md)。

## 持续集成与发布

每次推送到 `main` 和每个拉取请求都会在 GitHub Actions 上以 Linux、macOS 与 Node.js 22.13、24 的组合运行：校验提交的 `dist/` 与源码一致（`npm run check:dist`），重新构建并确认产物无差异，执行 `npm test`，再试生成发布包。

推送 `v*` 标签时，发布工作流先验证该提交的 Linux、macOS 四组测试，再运行 `npm run package -- --tag <标签>`，生成 `codex-relay-v<版本>.tar.gz` 及其 `.sha256` 校验文件，并创建 GitHub Release。标签必须与 `package.json`、`plugin.json` 的版本一致。本地可用 `npm run package` 在 `release/` 下生成同样的发布包。
