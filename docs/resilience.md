# 0.6.0 后台、恢复和性能验收

## 判断一个任务还能否继续

先看安装回执和实际执行端。反重力或桌面用 `relay_health`，终端用 `relay health --json`。对照版本、构建标识、协议和实际运行模式。0.6.0 使用 worker 协议 15，网页适配接口独立使用 v1。宿主进程、执行进程和远程连接是三个不同的故障点。

| 发生的事 | 预期行为 | 怎么处理 |
| --- | --- | --- |
| 关闭面板、断开 MCP 或终端 | 执行留在原任务库 | 按原 task ID 或请求键查任务，避免重复派发 |
| 反重力或 DSH 宿主退出 | 托管执行继续。原通道未恢复时暂存通知 | 重开原会话，核对原 noticeId、线程和执行结果 |
| 交付消息已发送、确认丢失 | 按路由和事件核对。结果已落库 | 先查看当前事件，旧通知不参加验收 |
| 执行进程重启、远端断开或写入结果不明确 | 核查原轮完成记录、命令、写锁和目标端进程。必要时转 blocked | 用 recover 查询原轮。出现 reconciliation 时先核实实际副作用，followup 只补余下工作 |
| 系统重启、用户退出登录或服务管理器失效 | 后台也可能停止 | 恢复用户服务，检查原生线程和工作目录。不要按任务标题直接重派 |
| 已合并工作树暂时不能归档 | 保留工作树与任务 | 核对忽略文件、暂存区和后续修改。恢复归档后再应用保留期 |

### 执行、通知与数据

- 每个入口保留自己的任务库、宿主身份和投递范围。不同入口复用调度、终端命令契约和读页规则。共享配置不会给新会话旧任务的控制权。一个数据目录由一个执行后台持有。
- 反重力入口 `sidecars/events/host.mjs` 从可信宿主生成回传路由。DSH 使用自己的会话适配。后台按数据目录和套接字目录确定用户服务标识，通知发送端按原路由回连。签名的就绪消息触发补投，离线通道不空耗普通重试。交付、阻塞和人工决定独立处理。
- macOS 通过当前图形用户域的 launchd，Linux 通过用户 systemd。Linux 默认把本机任务放在单独的 scope。SSH 场景隔离的是本机 SSH 客户端，远端机器、认证和网络仍影响执行。作用域隔离不能代替内存预算或机器断电保护。
- `CODEX_RELAY_HOST_MODE=auto` 为默认。反重力需要可信通道且使用默认套接字布局才自动尝试用户服务。已有同构建后台时优先复用。服务管理器明确不可用时可能退回宿主内运行。`service` 要求托管成功，`inline` 保留宿主内运行方式。构建不一致、服务身份不匹配或启动状态无法确认时先排查。`CODEX_RELAY_JOB_SCOPES=0` 可在不支持用户 scope 的 Linux 环境关闭任务分组。
- CLI 和桌面使用各自安装器登记的后台。Gemini 桌面与网页复用终端协议，保留各自对话标识和项目授权。Mac 离线任务箱单独校验项目、模式与每轮回执。Web 适配器只提供导入接口与开发样例。

## 共享调度与故障边界

- `~/.local/state/codex-relay-hub/hub.sqlite` 登记每个后台的任务库和名额。每个等待中的后台只保留一个排队位置，按进入顺序取空位。全局限 64，每个后台可用 `CODEX_RELAY_MAX_CONCURRENT` 进一步限制。写锁、授权、原生线程、结果和回传仍由原后台负责。跨机任务由发起机计数，目标机继续核对写锁。
- 进程持有操作系统文件锁。进程被杀后其他后台可回收名额。心跳仅用于等待位置，运行中暂停或长时间无输出不会释放名额。排队中才每 250 毫秒重试。`relay health --json` 看 `scheduler`，`relay ps --all` 查汇总和离线来源。测试专用 `CODEX_RELAY_HUB` 必须是绝对路径。所有需要共享限额的服务使用同一私有本地目录，勿跨主机共享 SQLite。
- 新工作树集中在调度目录下的 `worktrees`，旧副本保留原路径。`relay worktrees --check --all` 核对任务库与 Git 登记。无对应记录的副本保留现场。按原后台逐库备份，包含频道消息及相关工作树。不要在运行中复制或替换调度锁文件。
- [新入口](entrypoints.md)复用终端后台。每个宿主绑定项目与原对话，待处理快照可重放。单一宿主断开不会清空名额或消费回执。使用内联模式的旧宿主仍有进程共存风险。
- 每次派单和讨论按隔离配置启动 Codex。首次发起前要求空线程和空 `instructionSources`。个人记忆、技能指令和自动项目文档关闭。保留运行时权限及登录、线程存储。必要材料显式传入。已有线程按原历史续答。

## 托管后台操作

使用对应发布目录中的脚本。两个变量必须是该实例**实际使用**的绝对目录，不能把其他入口的数据路径代入。DSH 将最后的 `ag` 换成 `dsh`。在管理命令的环境设置这两个变量，不要把自定义套接字设置加入反重力全局环境。

```sh
export CODEX_RELAY_DATA=/absolute/path/to/data
export CODEX_RELAY_SOCKET_DIR=/absolute/path/to/socket-directory
node scripts/managed-worker.mjs status ag
node scripts/file-lists.mjs --data "$CODEX_RELAY_DATA"
```

`status` 核对服务名、运行构建与当前目录构建。只在服务切换或故障恢复时显式使用 `stop` 和 `start`。先确认所有执行和合并结束，暂停新提交并退出会自动重建后台的对应连接。停止命令只对匹配的用户服务生效。切换连接使用短期暂停接单机制，连接非正常结束会解锁。更老的后台需要在切换前复核活动状态。升级程序遇到活动任务会保留它们，处理完后再切换。

## 收件与恢复顺序

1. 查原请求和当前 `noticeId`。`review` 用 `review:true`，`blocked` 用 `acknowledge:true`，指定 `expectedNotice`。终端用 `relay gemini --watch ID`。执行、通知送达、审核与验收是不同状态。
2. 读取任务目标、日志、命令退出码及完整材料。`replyKey`、`diffReplyKey`、`worktreeReviewDelta.diffReplyKey` 分别以 `replyOffset=0` 读取。清单用 `filesKey` 和 `filesOffset=0`。每一项沿返回的 `nextOffset` 读到 null。键失效时重查本轮，历史原文缺失则核对实际文件。
3. `resumeIntent:recover` 处理原轮的恢复。写入结果不明确时核对目录、进程和外部资源。确认已做的步骤后，用当前事件和 `resumeIntent:followup` 提交剩余工作。需要用户做决定时先 `ask_user`。等待审核或人工决定期间不通过重派、强制清锁或手工更新数据库推进。
4. 独立检查实际交付。验收记入本轮依据，工作树检查合并结果。新变更引发新事件时重新核对。完成状态为 `done`。

### 大任务

桌面工具调用、反重力的上下文与停止钩子、终端的 `-` 共用流式 UTF-8 读取。写入管道时发完整正文并关闭写端。检查长文本可用 `node --test tests/test_codex_desktop.mjs tests/test_terminal.mjs`。测试会在隔离任务中核对含中文与表情的 64,000 个 UTF-16 单元讨论结论，检查多一个单元时拒绝并保留本轮验收机会。

任务正文和完整输出保存在 SQLite。超过 128 项的变更清单按每页 128 项存入 `task_file_pages`，主记录保留 16 项预览和计数。对外按约 48 KiB 的页预算切分，单个超大条目保留完整。每页校验任务、清单版本和摘要。首次升级会迁移已有长清单，需预留磁盘和写入日志空间。`scripts/file-lists.mjs` 省略操作时只读核对，`--pack` 转分页，`--expand` 展开供旧版读取。转换要求该库执行端已停且能取得排他锁。先做一致性备份，详情见 [安装与回退](release.md)。

## 实测方式

新增 `tests/benchmark_capacity.mjs` 跨三个测试后台运行 64 个模拟执行者并测排队和进程回收。`tests/benchmark_clean_context.py` 在本地捕获真实 CLI 的测试请求，检查埋入的指令标记。`tests/benchmark_peers.py` 用两笔原生任务核对定向回复和续答。`tests/test_entry.mjs` 覆盖跨传输重连、隔离、审核和工作树。原生用例需要可用登录。

使用干净源码目录、可用的测试用户环境和尚未使用的输出目录。默认组使用隔离目录与可控进程。`--extended` 加入大样本，`--faults` 对隔离测试进程注入退出和中断，`--user-service` 创建临时用户服务。`--native` 使用已登录的 Codex 并产生模型用量。`--ssh` 需预先配置的授权主机。`--browser` 需要可用的无头浏览器或测试驱动。macOS 可使用临时 WebKit 进程，避免测试浏览器弹出钥匙串提示。

```sh
npm ci
npm run build
npm run check:dist
npm test
python3 -B tests/bench_suite.py --output /tmp/relay-run --extended --faults --list
python3 -B tests/bench_suite.py --output /tmp/relay-run --extended --faults --user-service --native
```

- 桌面验证追加 `--desktop-codex /absolute/path/to/desktop-codex --previous /path/to/previous-checkout`，以临时配置实际加载旧版再检查新版技能发现。
- 跨机验证加 `--ssh ALIAS --gemini-peer /tmp/relay-…/checkout`，两端都用相同的已构建源码。测试只使用新建的临时工作区。挂载设备边界通过模拟卷清单和临时文件实测，真实可移动设备须单独记录。
- 测试浏览器加 `--browser`。macOS 使用 `swiftc tests/benchmark-webkit.swift -o /tmp/relay-test-webkit`，设置 `BENCH_WEBKIT=/tmp/relay-test-webkit`。词元专项在装有 tiktoken 的环境中加 `--encoding o200k_base`。
- 保留 `runs.jsonl`、各项输出与标准错误。核对 revision、buildId、平台、结果摘要、样本数、接受状态、实际写入次数和原路由投递次数。错误样本单列，修复后用新输出目录重跑。历史回放、故障注入、真实模型、假挂载文件操作和桌面端到端验收分别报告。
