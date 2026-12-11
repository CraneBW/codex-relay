# Relay 性能基准与运行路径

## 代码与依赖

| 组件 | 可复查的起点 | 与 Relay 的接口 |
| --- | --- | --- |
| Codex Relay | Mac、Arch 与 GitHub main 均为 7fbc733。性能改动在独立 Git 工作树 | Mac 与 Linux 宿主共用 MCP、队列、执行和通知 |
| Codex CLI | Mac 0.172.0。Arch 初期基准用 0.171.0，输入预读基准用 0.177.0。以安装版本生成的 App Server schema 校对接口 | JSON-RPC 原生线程、轮次、目标、输出和用量 |
| Antigravity | 自有宿主二进制。Arch 桌面版 2.36.0-1 | PreToolUse 签发派单身份，Sidecar 管理 worker，Agent API 向原对话投递 |
| DSH | Arch 的 dsh-cli 源码已同步到 dd3e3b8。DSH Web 从当前 profile 加载 Relay | 共用 worker，通过 agent.steer 唤醒负责对话 |
| ChatGPT Community | Arch 安装的 codex-desktop-git 26.1117.41037.r2283.g2fd3d3d4-1。独立上游源码检出 57bc183 | 受信钩子签发身份，由桌面 App Server 唤醒原聊天 |
| Server Control MCP | Arch 源码和其 GitHub main 均为 eb772fd。Arch 和 Mac 工作副本各有网关集成改动 | 私有本机套接字，外层 OAuth 与任务通知 outbox |
| 构建依赖 | Relay 无 Git 子模块。Node 依赖由 package-lock.json 锁定 | npm ci，Node 22.13+，系统 OpenSSH、Git 和 Codex |

同步保留了 Mac 原 Relay 工作区及各网关副本中的未提交编辑。网关工作副本的本地集成代码与 GitHub 提交需要分别标注版本。

## 派单、执行和验收

1. Antigravity 与 Community 的钩子，或 DSH 的工具适配器，为请求签发工作区、对话和投递路由。MCP 客户端复用到 worker 的 Unix 套接字。
2. Supervisor 验证派单身份和执行路径，通过当前或原始对话的 requestKey 保证幂等。SQLite 保存任务、通知和独立讨论记录。调度器按写锁、依赖和并发额度准入。
3. Codex App Server 在本机或 SSH 目标执行，创建或恢复原生线程。共享写任务另有目标机写租约。轮次提交前保存恢复凭据。重连先核对最新轮，必要时用摘要找到更早的轮次，再读取对应的原始条目。摘要缺少标识或接口不支持时回读完整历史。
4. 完成与阻塞先提交状态和 outbox，再按投递路由发送给原对话或显式接管后的对话。通知包含任务 ID 和事件 ID。当前纳入验收的事件与实际核对依据共同决定能否通过验收。
5. 任务详情默认返回结论、证据、变更文件和末条命令状态。审核需要的补丁、日志、原文和讨论记录可在同一次读取时指定。成组回传用一次 `relay_inspect(items)` 打开审核。逐笔核对后，可用同一次 `relay_control(action: 'accept', items)` 提交每笔的事件和依据。工作树合并在后台按仓库排队。Astra 的专用审核提示词在负责的主对话开始审核时读取，同批共享一份。

已经接入回传的宿主在收到交付或阻塞时唤醒负责的对话。发单对话可以先做别的事或结束当前轮。当前轮依赖结果时，Community 和私有网关的 `relay_wait` 在后台订阅该任务的变化，单次上限 18 秒。超时后执行端继续运行。仅注册 MCP 工具的客户端需要另接宿主回传才能自动开启下一轮。Community 和 DSH 的真实空闲验收记录见 [Relay 故障回归](relay-incidents.md#chatgpt-community-与-dsh-空闲自动验收实测)。

## 如何复现

先运行 npm ci 和 npm run build。比较同一机器、同一 Node 版本和同一文件系统内的两个检出。构建过的基线可以复用提交中的 dist。尽量顺序运行对照组。

~~~sh
node --expose-gc tests/benchmark_core.mjs /path/to/checkout 10000 151
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --case parallel --group-review --rounds 3
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --case parallel --group-review --group-accept --count 32
python3 -B tests/benchmark_hooks.py --checkout /path/to/checkout --samples 41
python3 -B tests/benchmark_host_context.py --checkout /path/to/checkout --encoding o200k_base
python3 -B tests/evaluate_host_context.py --checkout /path/to/checkout --model gpt-6.2-sol --effort low
python3 -B tests/benchmark_mcp_receipts.py --checkout /path/to/checkout --encoding o200k_base
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --native --case simple --case complex
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --native --host arch --case simple
python3 -B tests/benchmark_prompt_wire.py --checkout /path/to/checkout --builtin-provider
python3 -B tests/benchmark_prompt_wire.py --checkout /path/to/checkout --builtin-provider --input-snapshots
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --native --case simple --rounds 3 --compare-input-snapshots
python3 -B tests/benchmark_native_start.py --threads 8 --rounds 5
node --disable-warning=ExperimentalWarning tests/benchmark_recovery_history.mjs /path/to/checkout 41
python3 -B tests/benchmark_native_history.py --checkout /path/to/candidate --compare-checkout /path/to/baseline
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --case parallel --rounds 60
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --case parallel --rounds 12 --parallel-activity
node tests/benchmark_history.mjs /path/to/checkout 10000 256
node tests/benchmark_checkpoints.mjs /path/to/checkout 151
node tests/benchmark_streaming.mjs /path/to/checkout long 350 8
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --case parallel --parallel-streaming --count 32 --rounds 8
node tests/benchmark_ssh.mjs /path/to/checkout arch 8
BENCH_FIREFOX=/usr/bin/firefox npm run bench -- /path/to/checkout
npm test
~~~

- 核心基准固定历史和延期通知规模，测排队扫描、派单重试、新单准入、通知扫描、详情响应及 SQLite 载入。毫秒分位数使用 151 个样本。仅调度部分使用同步的执行替身，以便观察 Relay 本身。
- 生命周期基准使用 MCP、宿主身份钩子、真实 worker、SQLite 和隔离通知接收端。普通模式用确定性 CLI 夹具复现简单任务、复杂任务、长上下文、Astra 讨论、4 个会话的 32 张并发任务及丢失回执后的恢复。多轮用 --rounds。真实模式使用执行端已登录的 Codex，结果按文件内容或预期证据核对。
- 端到端报告分别记录宿主钩子、MCP 回执、排队、运行、首次通知和验收耗时。首次模型响应指 Codex 历史里记录的首条助手消息。MCP 传输按实际 JSON 行字节计量，模型供应商与 SSH 加密流量另有口径。CPU 和峰值 RSS 取 Relay worker 进程。
- 真实模型输入、输出、缓存读写和推理 Token 取 Codex 用量事件，独立用原生历史的 response_id 去重核对。模型轮次和带用量的实际回复数分别记录。订阅计费和未带用量的失败请求需要供应商侧账单或请求日志。缓存输入仍按供应商计费口径处理。 [OpenAI 缓存指南](https://developers.openai.com/api/docs/guides/prompt-caching)

## 数量级与消融

以下核心样本来自同一台 Mac 和同一个 Node 26.12.1。SQLite 夹具包含 10,000 条历史、2,500 条延期通知。延迟按 P50 / P95 / P99 报告，单位为毫秒。

| 路径 | 7fbc733 | cfb6b40 |
| --- | ---: | ---: |
| 空闲调度扫描 | 0.136 / 0.173 / 0.281 | 0.00021 / 0.00021 / 0.00096 |
| 同键重试 | 0.223 / 0.236 / 0.246 | 0.0304 / 0.0370 / 0.0405 |
| 新任务准入 | 0.560 / 0.779 / 1.068 | 0.247 / 0.311 / 0.950 |
| 延期通知扫描 | 2.604 / 3.000 / 3.356 | 0.00258 / 0.00300 / 0.00450 |
| 打开任务库 | 129.5 | 43.8 |
| 打开任务库的 CPU | 163.3 | 59.1 |
| 打开任务库时新增 RSS | 103.6 MB | 30.2 MB |
| 核心基准进程峰值 RSS（含准备夹具） | 286 MiB | 141 MiB |
| 默认查看长 Diff 任务的 JSON | 243,893 B | 1,865 B |
| 24 个上游的同值证据上下文 | 11,454 B | 2,598 B |
| 128 个指定任务等待者收到无关任务更新 | 128 次 | 0 次 |

| 独立改动 | 与上一阶段比较 |
| --- | --- |
| f626a27 调度和派单索引 | 空闲扫描 0.136 → 0.00021 ms，同键重试 0.223 → 0.0301 ms |
| d21732c 到期通知索引 | 延期通知扫描 2.548 → 0.00292 ms |
| f39316b 默认详情按需展开 | JSON 243,893 → 1,865 B，完整补丁可以单独读取 |
| c6b322d 补丁独立载入 | 打开任务库新增 RSS 103.1 → 24.0 MB |
| 90d6203 复用依赖索引 | 默认查看的 P50 0.125 → 0.0123 ms |
| 0481cd8 指定任务唤醒 | 无关更新触发的等待者从 128 → 0 |
| cfb6b40 上游证据去重 | 上游证据 11,454 → 2,598 B，可还原相同字段和值 |

111 张混合夹具任务两版均通过。MCP 响应累计 3,521,059 → 1,788,970 B，整组耗时 24.70 → 24.13 s。该组 Relay worker 的峰值 RSS 为 75,872 → 78,160 KiB，任务库载入的节省适用于较长的历史库。成组审核的 96 张任务中，打开审核从 96 次工具调用降到 12 次，整组耗时 15.22 → 10.34 s，验收 P95 从 4.40 → 2.82 s。Arch 另跑了 640 张连续并发夹具单，耗时 74.91 s，全部完成。

Arch 候选版 60 轮连续并发共 1,920 张夹具单，全部通过，耗时 218.26 s。Relay 回执 P50 / P95 / P99 为 1.10 / 1.83 / 5.93 ms，进程峰值 RSS 154.5 MiB。采样 RSS 从启动时 52.7 MiB 增至结束时 149.9 MiB。这个样本记录了历史积累时的常驻内存增长。

Arch 的 Firefox 看板样本包含 200 张单与 128 KiB 补丁。两版首次打开都是 185,943 B，后端 P50 为 0.330 → 0.341 ms，首次 Markdown 渲染 P50 都是 0.8 ms。持久化 P50 为 0.272 → 0.0246 ms。看板读取的尾延迟仍有波动，首开 P95 在这次对照里由 0.433 增至 0.524 ms。

### 宿主钩子与成组验收

Antigravity 的钩子按工具名匹配。懒加载的 `call_mcp_tool` 同时承载其他服务的调用。6de5d83 让能明确排除 Relay 的 broker 请求和常规 Stop 事件在启动 Node 前返回。可能属于 Relay 的事件仍由同一 JSON 处理器签名或处理，转义输入也走该处理器。使用安装配置指定的命令和相同输入，在 Mac、Node 26.12.1 上每类测 41 次。 [Antigravity 钩子匹配规则](https://antigravity.google/docs/hooks/#matcher)

| 钩子事件 | P50 / P95 / P99，毫秒 | 进程树 CPU P50，毫秒 |
| --- | ---: | ---: |
| 与 Relay 无关的 broker 调用 | 47.88 / 49.10 / 50.48 → 5.12 / 5.23 / 5.25 | 46.30 → 3.99 |
| 与 Relay 无关的调用，使用默认运行目录 | 51.13 / 52.74 / 54.22 → 4.60 / 5.08 / 5.18 | 48.73 → 3.59 |
| 无需处理的 Stop | 48.06 / 49.90 / 50.24 → 3.84 / 4.05 / 4.12 | 46.75 → 2.81 |
| Relay 直接调用 | 48.56 / 50.29 / 51.06 → 47.81 / 48.55 / 50.36 | 47.09 → 47.72 |
| Relay 懒加载调用 | 49.01 / 50.48 / 50.74 → 50.44 / 51.97 / 52.60 | 47.50 → 49.27 |

共同宿主开销的收益集中于无需进入 Relay 的事件。实际懒加载派单的中位数增加 1.43 ms。接管确认、签名及转义载荷通过安装入口回归。

146e193 让负责对话在一组结果均已核对后用一次调用提交。每张单仍经过原有的归属、当前事件与审核检查。单张单失败会返回这一项的错误。工作树先回报排队或处理中，实际合入后才进入 `done`。合入后仍在清理时，验收重试复用同一次操作。

每组使用相同的 32 张任务和 4 个对话，三轮轮换执行顺序。各组均验收 96/96 张。基线和候选均已启用成组打开审核。使用同一候选分支省略或添加 `--group-accept`，可独立测量合并验收调用的收益。延迟分位数取每组 96 张任务，其余数据为每轮中位数。

| 指标 | 6f254c0 逐笔验收 | 146e193 逐笔验收 | 146e193 成组验收 |
| --- | ---: | ---: | ---: |
| 验收工具调用 | 32 | 32 | 4 |
| 验收请求与响应总字节 | 125,536 | 125,536 | 16,384 |
| 验收返回文本字节 | 49,920 | 49,920 | 3,628 |
| 全流程秒数 | 3.362 | 3.347 | 2.066 |
| 验收延迟 P50 / P95 / P99，秒 | 1.789 / 2.738 / 2.907 | 1.796 / 2.730 / 2.917 | 1.148 / 1.872 / 1.933 |
| 任务每秒 | 9.52 | 9.56 | 15.49 |
| Relay worker CPU，毫秒 | 218.0 | 218.5 | 210.1 |
| Relay worker 峰值 RSS，MiB | 65.69 | 65.66 | 65.41 |

验收工具调用减少 87.5%，该夹具的全流程耗时减少约 38%。结果来自本机的 MCP、签名、worker、SQLite 和 CLI 夹具。模型计费用量由真实模型实验另行记录。桌面回归让一次 `relay_wait` 保持等待至任务交付，并检查其他对话无法等到本单结果。Git 工作树回归检查同一分支的两张单依次合入。此轮 Mac 完成验证，Arch 发布测量受主机离线限制。

### 历史数据与检查点

在相同的 225.5 MB SQLite 夹具中装入 1 万条任务，95% 已结束。e1193e3 将已结束任务的提示、命令输出和事件日志留在原有记录中，打开详情或续跑时读取。活跃任务保留完整对象。两台机器各比对 256 个完整详情，序列化哈希一致。

| 量度 | Mac | Arch |
| --- | ---: | ---: |
| 打开任务库耗时 | 262.9 → 152.8 ms | 263.6 → 165.6 ms |
| 打开后新增 JS 堆 | 175.3 → 21.6 MB | 175.3 → 21.6 MB |
| 打开后新增 RSS | 266.7 → 51.0 MB | 246.1 → 50.8 MB |
| 连续查看 256 个详情后新增 RSS | 268.5 → 88.4 MB | 247.6 → 85.2 MB |
| 历史完整详情 P50 | 0.0046 → 0.033 ms | 0.0057 → 0.037 ms |

打开和查看后的堆、RSS 分开采样。长历史启动的收益适用于带日志与正文的记录。相同 Arch 轻量压测的 1,920 张单两版全部通过，峰值 RSS 为 154.5 → 151.9 MiB，耗时 218.26 → 221.58 s。每单另加长目标与五条命令输出的 384 张单也全部通过，峰值 RSS 为 145.6 → 146.6 MiB，耗时 44.26 → 44.37 s。两组连续派单的峰值 RSS 变化很小。 [Node.js 进程内存指标](https://nodejs.org/api/process.html#processmemoryusage)

c73a4cd 写检查点时复用了命令列表中的当前命令。151 次相同的 Mac 持久化更新中，单条正文由 33,277 降到 16,891 B，WAL 新增字节从 1,895,200 降到 1,260,720 B。重启后两种存储格式均能还原原始日志与当前命令。

#### 已结束任务与看板刷新

`ec2c42a` 把已结束任务的结果正文留在原有 SQLite 记录中。打开任务详情或构建下游派单时读取结论、依据和分歧。已验收任务续跑沿用原生会话。`fe51954` 单独缓存已结束任务的排序、汇总和当前筛选，进行中的任务更新时只重算仍开放的任务。任务进入或离开归档状态时重建历史缓存。看板最多缓存 100 条已结束任务的行摘要，已打开的依赖图仍保留其节点。

Mac Node 26.12.1 上，三组各使用同一份 246.8 MB、1 万条记录的夹具。每组先读 256 张详情，再遍历 250 页、运行 4 次筛选，最后更新同一张开放任务的用量 41 次并刷新看板。每个阶段的详情与列表内容哈希完全一致。表中为三组的中位数，堆与 RSS 用强制垃圾回收后的进程读数减去加载前读数。

| 量度 | 5191f5f | ec2c42a | fe51954 |
| --- | ---: | ---: | ---: |
| 开库耗时，ms | 230.87 | 218.79 | 211.21 |
| 开库后新增 JS 堆，MB | 40.35 | 33.06 | 26.81 |
| 遍历分页后新增 JS 堆，MB | 48.54 | 41.25 | 27.82 |
| 全部操作后新增 JS 堆，MB | 50.38 | 43.09 | 32.48 |
| 全部操作后新增 RSS，MB | 144.43 | 135.92 | 121.03 |
| 用量更新后的筛选刷新 P50 / P95 / P99，ms | 5.660 / 6.635 / 10.047 | 5.368 / 6.502 / 9.633 | 0.279 / 0.335 / 4.405 |
| 完整详情 P50，ms | 0.0342 | 0.0327 | 0.0338 |
| 精简详情 P50，ms | 0.0050 | 0.0190 | 0.0188 |

精简详情打开归档结果时增加一次 SQLite 读取。常规分页 P50 为 0.087 → 0.091 ms。通过常规 MCP 入口对照 20 轮、共 640 张长日志夹具单，两版均完成全部派单和验收。整组耗时 44.41 → 43.29 秒，worker 峰值 RSS 为 139.7 → 138.0 MiB。

~~~sh
node tests/benchmark_history.mjs /path/to/checkout 10000 256 --board-residency
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/checkout --case parallel --count 32 --rounds 20 --group-review --group-accept --parallel-activity
~~~

### 并发命令输出

执行处理器产生的输出预览原先每张单单独写入一份完整任务正文。复用正文后，将同一计时窗口内的运行中预览放入同一事务。单条写入被拒绝时，该批回滚并逐项提交，从而保住可写记录。派单、归属、停止意图和验收继续使用原来的持久事务。 [SQLite WAL](https://www.sqlite.org/wal.html)

最终实现把当前输出和更新时间放在原任务 JSON 的末尾。工作进程只保留已提交正文的 UTF‑8 字节位置。SQLite 从已有行复用前半段，并用新输出替换后半段。元数据或差异发生变化时重写整条记录并重算位置。字段位置不匹配或使用其他编码时采用完整写入。 [SQLite substr](https://sqlite.org/lang_corefunc.html#substr)

Mac Node 26.12.1 每种负载和代码版本重复 5 次并轮换顺序。每次将 8 张任务的 8,400 条相同输出增量送入实际执行事件处理器，测 350 个预览窗口，再重开库核对输出、原任务目标和用量。短任务的状态较小，长任务保留 16,000 字符的目标及五条命令，混合负载每 8 个窗口增加用量更新。以下为五次中位数，WAL 用十进制 MB。

| 工作负载 | 成功提交的预览事务 | WAL MB | Relay CPU 毫秒 | 窗口 P50 / P95 / P99 毫秒 | 峰值 RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| 短任务 | 2,800 → 350 | 34.61 → 13.15 | 93.33 → 54.02 | 0.243 / 0.296 / 0.376 → 0.126 / 0.182 / 0.216 | 66.3 → 65.1 |
| 长任务 | 2,800 → 350 | 46.10 → 15.49 | 365.91 → 124.50 | 1.019 / 1.125 / 1.359 → 0.332 / 0.402 / 0.474 | 105.8 → 104.1 |
| 混合负载 | 2,800 → 350 | 50.58 → 21.34 | 383.20 → 157.31 | 1.050 / 1.159 / 1.957 → 0.337 / 0.974 / 1.799 | 105.5 → 107.2 |

长任务消融依次使用 50dd5fd、fe50e7d、83ecb98、26db4b6。四个版本的 CPU 分别为 365.91、166.93、144.91、124.50 ms，WAL 分别为 46.10、28.21、17.42、15.49 MB。混合负载在 JavaScript 保留正文时的峰值 RSS 为 161.0 MiB，改为 SQLite 中复用后降至 107.2 MiB。定长窗口测量隔离了模型推理和真实时钟等待。

Mac 的正常 MCP 流水对照在 4 个对话中各运行 256 张单。两版都核对了最后两条命令的输出标识和最终验收。总耗时 48.56 → 48.96 s，worker CPU 2.136 → 2.120 s，峰值 RSS 125.4 → 126.1 MiB。每张夹具单持续输出约 0.9 s，这批的整体吞吐与内存接近基线。

另以 64 张单开启 V8 CPU 采样，合并后样本中耗时最高的函数仍是事务提交路径。Mac 真实 Codex CLI 0.172.0 的写入任务按要求汇总并写入文件，回传后核对内容并验收。

### 原生会话恢复

e9c5cfe 将恢复查询从每页拉取 20 个完整轮次改为先取最新的一轮。需要再往前追溯时，用摘要定位已保存的原轮 ID 或任务标识，再取该轮的原始条目。成功命令和 MCP 调用的历史输出可延后读取。正在运行的命令仍交给原恢复机制追踪。摘要找不到标识时检查完整记录，旧版接口也走相同的兼容路径。 [Codex App Server 历史分页](https://learn.chatgpt.com/docs/app-server#list-thread-turns)

Mac Node 26.12.1，两个版本交替运行五次，每次每个场景取 41 个样本。长会话夹具含 64 轮，每轮保留约 70 KiB 命令输出。表中的时间是各次分位数的中位数，覆盖 JSON 编解码和 Relay 定位。

| 场景 | 历史 RPC 次数 | 响应字节 | P50 / P95 / P99，毫秒 |
| --- | ---: | ---: | ---: |
| 单轮短历史 | 1 → 1 | 441 → 441 | 0.004 / 0.010 / 0.013 → 0.004 / 0.007 / 0.013 |
| 长会话恢复最新轮 | 1 → 1 | 1,534,787 → 80,324 | 1.215 / 1.435 / 2.150 → 0.061 / 0.110 / 0.246 |
| 长会话恢复较早轮次 | 3 → 3 | 4,604,328 → 107,182 | 4.997 / 5.410 / 5.763 → 0.160 / 0.202 / 0.211 |
| 较早轮次的启动回执丢失 | 3 → 3 | 4,604,328 → 107,182 | 4.990 / 5.247 / 5.301 → 0.154 / 0.191 / 0.201 |
| 恢复最新轮仍运行的命令 | 1 → 1 | 1,527,750 → 73,287 | 1.900 / 1.986 / 2.014 → 0.094 / 0.131 / 0.147 |
| 历史确实缺少原轮 | 4 → 6 | 4,911,301 → 4,930,593 | 5.470 / 5.723 / 5.753 → 6.283 / 6.894 / 7.203 |

较早轮次恢复的响应量缩小约 43 倍。历史确实缺失时，先筛查摘要再回读完整历史，多两次请求。基准核对了同轮 ID、状态、完整结论和活动命令。通过 Mac 本机以及模拟 SSH 入口执行了回执丢失、过程重启和同会话续跑回归。

实际 Codex CLI 0.172.0 通过正常派单和三次续跑生成原生历史，模型响应来自隔离的本地夹具。两个版本重开同一原生线程，通过原任务标识找回第一轮的完整证据。首轮命令输出为 64 KiB 时，恢复响应正文合计 72,108 → 5,567 B。使用短文件复验时为 4,075 → 5,567 B。两组单次本机耗时分别为 1.76 → 3.65 ms 和 2.12 → 2.68 ms。较早轮次用三次请求代替一次，长输出节省带宽，短历史的请求成本更高。用 `--fixture-bytes 0` 复现短文件。两套 Node 版本均通过 236 项单测、50 组端到端回归及 3 项预期跳过。Arch 的真实 SSH 恢复仍待主机上线复验。

本轮首轮提示词消融使用同一 CLI、Sol 模型配置与隔离供应商，两组各两张任务。关闭三组多代理开关或关闭插件、应用与记忆后，首轮请求均为 79,052 B。仅关掉暂停工具时为 78,524 B。保持当前默认能力。另用安装版 CLI 测了只注入程序记录而不开模型轮次的路线。记录写入 rollout，重启后原生列表仍找不到该标题，暂未用于需要原生会话的派单。

### 查找原对话的任务

5d06107 在现有任务索引中维护对话的任务引用。归属和委托在同一处理路径更新，保留原有权限与同时间戳任务的顺序。1 万条全局历史中，查询仅有两张单的对话，Mac P50 为 0.160 → 0.0107 ms，Arch 为 0.180 → 0.0101 ms。查询约 1,400 张单的对话，Mac 为 0.525 → 0.405 ms，Arch 为 0.487 → 0.398 ms。该夹具的新增堆开销分别约为 1.0 MB 和 0.5 MB。

同一轮 Arch 消融依次运行 9ebadeb、5d06107 和 1ac685a。三个版本对两张单的对话查询 P50 分别为 0.143、0.0101 和 0.0120 ms，对密集对话分别为 0.469、0.389 和 1.400 ms。1ac685a 使用 SQLite 归属索引作为对照。产品通过 5d06107 复用内存任务引用，以减少频繁查询中的结果行分配。

### 双向 SSH

9ebadeb 只压缩随写租约请求发送的固定 runner 程序，现有 SSH 设置、权限和过程回执沿用。每方向各测八次占用及释放，统一关闭连接复用和 SSH 层压缩以便对照。基准取 OpenSSH 连接的传输统计，接收端确认同一个目标身份和成功回执。 [OpenSSH 手册](https://man.openbsd.org/ssh)

| 方向 | 操作 | 发送字节中位数 | 接收字节中位数 |
| --- | --- | ---: | ---: |
| Mac → Arch | 占用 | 15,168 → 8,384 | 1,652 |
| Mac → Arch | 释放 | 15,200 → 8,416 | 1,636 |
| Arch → Mac | 占用 | 16,692 → 9,908 | 4,264 |
| Arch → Mac | 释放 | 16,724 → 9,948 | 4,240 |

这组字节统计覆盖租约连接本身。调度、模型推理与外部链路延迟分别验证。同一候选代码用两个方向的真实远端 Codex 各跑了一张写单，核对了目标机、工作目录、回传事件和实际输出文件内容。执行端的原生会话索引和 SQLite 记录均有指定标题。

### 独立验证分支

- 私有网关工作树以 Arch 当前桥接脚本的 SHA-256 对照源码。36 张夹具任务从派单到网关收件的 P50 / P95 / P99 为 1001 / 1004 / 1004 ms → 29.0 / 30.6 / 188.3 ms。锁住 outbox 后成功补发，重启后仍只有一条同事件回执。网关以 SQLite 事务完成去重和批量发布。
- 共享 App Server 在真实 Mac CLI 上创建 8 条临时线程。5 轮启动中位数 301.7 → 143.6 ms，App Server 合计 RSS 约 1,016 MiB → 170 MiB。MCP 路径的真实 4 张只读单两组均通过，App Server 进程 4 → 1，启动 P50 236 → 21 ms。带目标线程 ID 的正常中断保持另一任务运行，强制杀整个进程仍会使共享的任务断开。原型保留在独立分支，便于继续验证故障隔离。
- `perf/exclusive-warm-codex-20261211` 的 `0234407` 保留每张运行任务独占进程的设计。在 Mac 的 16 张和 48 张连续只读对照中，两种方案各完成 64 张，原生 Codex 进程启动总数为 64 → 8。48 张组的首个模型请求与验收 P50 分别为 133.58 → 109.89 ms、460.12 → 338.36 ms。验收时抽样的闲置进程多占约 108 MiB，P99 有所增加。候选分支记录了原生会话验收、强制停止隔离和复现命令。
- 私有网关 18ff537 与 Server Control MCP 7dbe1ad 增加写入后的本地唤醒，MCP 回调仍走既有订阅。接收端恢复时会先清空已提交记录，旧组件混用或信号丢失时仍由原有定时检查补发。Mac 20 个等价事件从写入到回调替身的 P50 / P95 / P99 为 28,337 / 29,845 / 30,012 ms → 1.84 / 3.42 / 3.54 ms。两版整条链路各派一张测试单，派单到回调由 30.01 s 降至 32.6 ms。两种新旧组合均在约 30 s 后送达。归属核对、写入锁重试和重启去重通过测试。当前统计覆盖本地回调与队列，客户端开轮耗时另行测量。

Webhook 的复现脚本使用 Python 3.11 以上版本。从两个隔离检出分别运行基线和候选的同一负载。

Arch 候选版派单到回调为 26.4 ms，20 个 outbox 事件从写入到回调的 P50 为 0.54 ms。Mac 通过 Server Control MCP 全部 47 项测试，Arch 通过积压恢复、事件唤醒及 Relay 跨进程投递。真实宿主验收记录独立于这批回调夹具。

~~~sh
python3 -B /path/to/scm-candidate/tests/benchmark_events.py --checkout /path/to/scm-checkout
python3 -B tests/benchmark_gateway.py --checkout /path/to/relay-gateway --count 12 --verify-retry \
  --receiver-checkout /path/to/scm-checkout
~~~

### 真实模型与平台

- Mac 本机验证简单只读、分组计算并回写、长上下文、Astra 讨论及上游证据汇总。Arch 本机验证只读，Mac → Arch 与 Arch → Mac 均验证读取和写入。测试通过正常 MCP 工具入口发单，由隔离的接收端记录回传和验收。
- 同模型、同任务的两条 Mac 真实对照中，基线输入 43,594–43,598 Token，当前输入 43,608–43,611 Token，每条均记录 2 次模型回复。输出分别为 125–127 和 156–158 Token。缓存读命中随请求变化。这组样本的执行端用量没有下降，前述 MCP 字节和工具调用收益各自计量。
- 候选版这两条真实短任务的首轮采样输入各约 21,737 Token，缓存读为零。第二次采样输入各约 21,873 Token，其中 21,504 来自缓存。CLI 记录的基础说明长约 18,000 字符，其余输入的各组成仍须在请求级别拆分。
- 真实模型初步消融发现，关闭部分可选插件与上下文功能可降低首次输入，额外回复会抵消收益。继续以模型和任务固定的成对实验验证工具范围，再选择默认行为。

### 宿主提示词与工具定义

Antigravity 在插件启用时加载 `rules/AGENTS.md`，示例技能正文按需加载。`b1740b1` 将常驻规则收敛到派单边界、原对话归属、验收、权限和接管，将模板配置细节放到 README。`3ce35df` 和 `423cf88` 精简参数旁重复的说明，保留逐模型的思考上限、eager 工具集合和 MCP 参数契约。 [Antigravity 插件规则与按需技能](https://antigravity.google/docs/build-plugins/#rules)

基准从构建后的服务读取实际 `tools/list`，按安装配置选取 eager 工具，再和常驻规则、技能索引拼接。用同一编码估算 Relay 自身的文本占用。字节按 UTF‑8 实测，Token 用 `o200k_base` 估算。三版去掉描述后，工具名、输入结构、必填项、约束和宿主标注的 SHA-256 一致。

| 指标 | 90f33a0 基线 | b1740b1 精简规则与示例 | 423cf88 再精简工具说明 |
| --- | ---: | ---: | ---: |
| 常驻规则估算 Token | 3,387 | 1,256 | 1,256 |
| 含 eager 工具的固定上下文估算 Token | 9,380 | 7,238 | 5,983 |
| 显式加载示例后的估算 Token | 11,524 | 7,990 | 6,735 |
| 固定上下文字节 | 33,075 | 25,280 | 20,325 |
| 完整 `tools/list` 正文字节 | 24,244 | 24,244 | 19,098 |

另用实际 Codex CLI 0.172.0 和 `gpt-6.2-sol`（low），按两对运行基线与 `423cf88`。每次输入相同的 11 个模拟情况，覆盖 SSH 只读预读、原生目标、恢复、人工验收、批量验收、接管和权限。检查模型选择的工具、参数、任务与事件对应关系以及权限边界。每次生成一轮工具调用计划，实际宿主投递由端到端测试验证。

| 指标 | 基线第 1 次 | 新版第 1 次 | 基线第 2 次 | 新版第 2 次 |
| --- | ---: | ---: | ---: | ---: |
| 通过场景 | 11 / 11 | 11 / 11 | 11 / 11 | 11 / 11 |
| 输入 Token | 38,270 | 34,884 | 38,270 | 34,882 |
| 输出 Token | 1,193 | 1,212 | 1,303 | 1,247 |
| 缓存读取与写入 Token | 0 | 0 | 0 | 0 |

固定上下文的估算用量下降 36.2%。包含 Codex 自带上下文和评估场景的原生输入实测下降约 8.8%。实测用量来自 Codex 的轮次报告。Antigravity 宿主模型的 Token 和账户实际计费仍需各自的用量记录。

Mac 上的 Node 26.12.1 和 22.13.0 分别通过 236 项单测和 50 组使用测试替身的端到端回归，各有 3 项单测按条件跳过。默认单测并发下有临时进程启动用例超时。单独重跑超时用例后通过，两套完整单测将并发设为 2 后通过。

一张只读夹具任务通过实际 MCP 派单和验收。`relay_dispatch` 的结构化回执为 1,184 B，常规 `relay_control(accept)` 为 1,524 B，对应约 362 和 490 个估算 Token。两者的旧客户端文本副本与结构化正文相同。仅保留状态、标识和结果位置的离线字段投影分别为 220 和 163 B，对应约 80 和 75 个估算 Token。该基准保留原工具行为，用于后续回执设计及真实模型验证。 [MCP 工具返回格式](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content)

### 对话回执

`a625e5d` 在宿主返回给模型时精简新任务、排队或运行中的续跑，以及已完成的验收回执。派单保留执行地点、原生会话名称、有效权限和排队原因。验收保留决定最终状态的合并结果和工作树位置。审核、阻塞、异常和显式 `include` 请求沿用原返回。Antigravity 通过插件 MCP 配置中的环境变量启用，Community 通过专用宿主入口启用，DSH 从原生工具返回。直接启动的 MCP 服务和私有网关旧协议兼容原来字段。 [Antigravity 插件 MCP 配置](https://antigravity.google/docs/build-plugins/#plugin-path-variables)

在同一台 Mac 上按基线和候选交替做三对夹具任务，从 `mcp_config.json` 启动实际入口。每张单用相同四次工具调用走完派单、查看、审核和验收。下表记录结构化正文的 UTF‑8 字节和 `o200k_base` 的估算中位数。兼容文本同步采用相同正文。

| 回执 | 字节 3d8124d → a625e5d | 估算 Token 3d8124d → a625e5d |
| --- | ---: | ---: |
| 派单 | 1,184 → 418 | 367 → 133 |
| 查看 | 2,107 → 2,107 | 700 → 691 |
| 开始审核 | 2,313 → 2,313 | 802 → 786 |
| 验收完成 | 1,524 → 161 | 496 → 85 |
| 派单与验收合计 | 2,708 → 579 | 863 → 218 |

UUID 和时刻导致估算 Token 略有波动。派单与验收结构化字节下降 78.6%，估算 Token 中位数下降 74.7%。直接 `node dist/server.cjs` 的兼容入口实测仍分别返回 1,184 B 和 1,524 B。工作树冲突与阻塞证据在语义测试中完整保留。

真实 GPT‑6.2 Sol（low）对从两个 MCP 入口捕获的五段记录回放，分别通过派单、审核、确认验收、原会话续跑和过期通知五项判断。评估进程使用 CLI 0.172.0，隔离用户配置和插件。两轮的输入 Token 为 18,941 → 17,990，输出为 378 → 374，缓存读写均为零。真实模型读取的是回放，工具调用、状态变更及错误校验由隔离环境中的实际 MCP 夹具完成。使用默认用户配置的探索样本也均通过，整轮输入波动较大，因此性能归因使用固定配置下的对照及正文的直接计量。

Mac 上 Node 22.13.0 和 26.12.1 均通过 239 项常规单测和 50 组端到端回归。独立补跑使用 SHA‑256 校验通过的旧发行包，两套 Node 各通过全部 10 项发布测试，其中包括常规运行跳过的三项旧版升级回滚测试。私有网关 `2f6f1ac` 通过 12 张单、重启补发和确认回执兼容的自动化测试，普通派单和验收的结构化回执分别为 229 B 和 111 B。 [旧发行包 v0.2.0](https://github.com/CraneBW/codex-relay/releases/tag/v0.2.0)

~~~sh
python3 -B tests/benchmark_mcp_receipts.py --checkout /path/to/baseline --encoding o200k_base --plugin-entry
python3 -B tests/benchmark_mcp_receipts.py --checkout /path/to/candidate --encoding o200k_base --plugin-entry
python3 -B tests/benchmark_mcp_receipts.py --checkout /path/to/candidate --encoding o200k_base
python3 -B tests/evaluate_mcp_receipts.py --checkout /path/to/baseline
python3 -B tests/evaluate_mcp_receipts.py --checkout /path/to/candidate
~~~

### 审核证据与批量落库

`f885bd4` 在校验负责对话和事件并处理请求后、写出 worker 回执前，整理发给模型的审核字段。普通交付保留目标与执行范围、结果与证据、变更路径、命令摘要和本次通知。阻塞原因、Astra 结论与分歧也随对应任务回传。同批审核共用一份 Astra 审核指南。显式详情、补丁和合并异常由完整格式返回。与旧 worker 通信时由客户端整理原格式回执，兼容入口继续返回完整数据。

在 Mac 上用 Antigravity 插件 MCP 配置、真实 worker 和隔离 SQLite 做三对对照，通过 Unix 套接字转发器计量实际回执。批次含 6 张普通交付、1 张阻塞和 1 张 Astra 讨论。表中为 `e92f673` → `748dbd2` 的中位数。Token 仅根据 MCP 结构化正文用 `o200k_base` 估算。

| 回执 | Worker 回执 B | MCP 完整响应 B | MCP 结构化正文 B | 估算 Token |
| --- | ---: | ---: | ---: | ---: |
| 派单 | 1,195 → 444 | 967 → 967 | 410 → 410 | 132 → 134 |
| 单笔审核 | 2,325 → 975 | 4,972 → 2,096 | 2,305 → 940 | 797 → 343 |
| 成组打开 8 笔 | 19,471 → 8,545 | 41,190 → 18,140 | 19,451 → 8,510 | 6,715 → 3,114 |
| 显式完整详情 | 3,152 → 3,152 | 6,740 → 6,740 | 3,132 → 3,132 | 1,078 → 1,074 |
| 验收完成 | 1,521 → 196 | 434 → 434 | 161 → 161 | 86 → 81 |

批量审核的 worker 回执字节下降 56.1%，正文估算 Token 下降 53.6%。UUID 和时间戳会使等长正文的估算 Token 略有波动。用实际 CLI 0.172.0 和 GPT‑6.2 Sol（low）各回放一次真实 MCP 捕获记录。两组均通过派单、审核、验收、同会话续跑、过期事件五项判断。输入 Token 为 18,008 → 17,562，输出为 375 → 385，缓存读写均为零。隔离夹具执行工具与状态流转，真实模型只读取捕获的记录。

`748dbd2` 将同批已通过身份和事件校验的审核打开状态一起提交。SQLite 拒绝批次写入时，事务回滚后逐笔保存，健康任务继续，拒写和过期任务保留各自的错误。真实 SQLite 触发器回归核对了失败后的状态、重新打开数据库和重试。以 `f885bd4` 为基线隔离测量本改动，三组各 201 次、每次 8 张，单次事务提交稳定为 8 → 1。P50 / P95 / P99 为 0.385 / 0.618 / 1.195 → 0.195 / 0.372 / 0.886 ms。每组只计审核调用的 CPU 时间为 69.52 → 43.63 ms。

普通 MCP 兼容入口两组各完成 3 轮 32 张夹具单，均为 96/96，包含通知、成组审核和验收。整组耗时 6.385 → 6.473 s，原格式回传字节相同。上述时延收益来自独立的审核数据库测量。

~~~sh
python3 -B tests/benchmark_review_protocol.py --checkout /path/to/baseline --encoding o200k_base --count 8
python3 -B tests/benchmark_review_protocol.py --checkout /path/to/candidate --encoding o200k_base --count 8
node tests/benchmark_review_transactions.mjs /path/to/f885bd4 8 201
node tests/benchmark_review_transactions.mjs /path/to/candidate 8 201
python3 -B tests/benchmark_lifecycle.py --checkout /path/to/candidate --case parallel --count 32 --rounds 3 --group-review --group-accept
~~~

### 明确指定的只读输入

真实 CLI 经正常派单入口连接隔离的本地供应商夹具。相同目标和固定内容下，Sol 首次请求约 79 KB，其中约 75.8 KB 是开发者上下文。原始两次请求平均 158,975 B，预读后一次请求平均 79,247 B。夹具通过实际 Codex 工具执行或首轮输入中的原始标识取得同一结果。可加 `--encoding o200k_base` 记录本地分段估算，真实用量以下表为准。

9c86bc1 用 App Server 的 `command/exec` 在实际执行机的只读沙盒预读显式声明的小型文本。首轮原任务带入原样快照供模型引用，恢复已开始的轮次或提交后续问题沿用现有会话。逐段打开相对路径以跳过符号链接，只接受完整 UTF‑8 普通文件。旧执行端或预读失败时保留原始任务。 [Codex App Server 文档](https://learn.chatgpt.com/docs/app-server)

以下各对照沿用原目标、工作目录语义和验收标识。Mac 本机短任务交替对照顺序，每组 3 张。双向 SSH 和长上下文各 1 对。真实 CLI 执行全部 12 张单，隔离的基准程序模拟负责对话，按实际通知核对并提交验收。Token 为每张单的中位数，模型回复按原生记录里的响应 ID 去重。

| 真实路径 | 模型 | 回复数 | 输入 Token | 输出 Token | 缓存读 Token |
| --- | --- | ---: | ---: | ---: | ---: |
| Mac 本机短任务 | Luna / low | 3 → 1 | 65,607 → 21,788 | 200 → 45 | 43,392 → 0 |
| Mac → Arch 短任务 | Luna / low | 3 → 1 | 60,983 → 20,253 | 202 → 46 | 40,320 → 0 |
| Arch → Mac 短任务 | Luna / low | 3 → 1 | 65,530 → 21,779 | 177 → 43 | 63,744 → 0 |
| Mac 本机长上下文 | Sol / low | 2 → 2 | 54,747 → 54,832 | 159 → 134 | 27,264 → 27,264 |

首批探索另有四张 Luna 单。两张预读单成功，对照组一张成功、一张因模型误解只读权限而阻塞。长上下文样本两组都主动读文件，因此保留显式启用。真实样本的缓存命中有冷暖差异，Arch → Mac 对照的非缓存输入为 1,786 → 21,779 Token。订阅账单金额需要账单侧数据。原始报告记录响应、缓存及验收状态，单一方向的样本量用于路径验收。
### 代码规模与回归

- 按 `src` 和 `sidecars` 计，26db4b6 相对 7fbc733 增加 712 行、删除 258 行，净增 454 行。改动包含索引、按需详情、历史存储、通知协调、只读输入预读和合并流式写入。
- 预读版本在 Mac Node 26.12.1、Mac Node 22.13.0 和 Arch Node 26.15.0 上各通过 226 项单测与 50 组端到端回归，各有 3 项平台条件跳过。Node 22.13.0 的兼容验证覆盖 SQLite 游标在强制垃圾回收期间继续迭代。 [Node.js SQLite 游标缺陷](https://github.com/nodejs/node/issues/57493)
- 26db4b6 在 Mac Node 26.12.1 和 22.13.0 上各通过 228 项单测与 50 组端到端回归，各有 3 项平台条件跳过。覆盖流式写入锁竞争、单行失败后补写、停止与接管、原生会话恢复和备份还原。该次 Arch 对等端离线，Linux 的本轮回归尚未执行。

## 实现依据与后续实测

- 派单通过 SQLite 的现有唯一索引查找当前归属，只在内存索引保留发生过归属迁移的回执。调度只遍历有行动的任务，保持原有准入顺序。
- 通知用 SQLite 局部索引读取已经到期的记录，并只看下一条延期时间。有通知发送空位时由定时器或新提交唤醒。 [SQLite 局部索引](https://sqlite.org/partialindex.html)
- 默认详情和补丁读取分别度量。比较同一份完整内容时，使用 include: ["full"]。
- 补丁正文保存在已有的 task_diffs 表，历史库内联补丁按需兼容读取。看板和启动先读任务正文的其余字段。关键状态和通知继续使用 WAL FULL。 [SQLite WAL](https://www.sqlite.org/wal.html)
- 独立模型推理耗时是整体时延的下限。衡量整单加速时，应使用同负载的外部推理时间和 Relay 处理时间。实际计费、原宿主模型启动后的用量、共享 App Server 硬停止的隔离与恢复、耐久内存行为和生产宿主安装验证仍待完成。
