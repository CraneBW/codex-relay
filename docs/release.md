# 安装、核对与回退

发布包内含可直接运行的插件。先核对下载文件的 SHA-256，再从解压目录运行安装器。以下命令同样适用于 macOS 和 Linux。

```sh
shasum -a 256 -c codex-relay-v0.6.0.tar.gz.sha256
tar -xzf codex-relay-v0.6.0.tar.gz
cd codex-relay
node scripts/install.mjs
```

先停止新派单，核对各入口的活动任务、排队、合并、阻塞和待审回执。完成活动任务后退出对应的 Antigravity 连接。已经托管的独立服务另行停止，详见下节。安装器检查后台锁和本地修改，保留用户自行添加的文件。复制或切换中断后，从同一解压目录重新运行安装命令即可重试。如果中断时切换已开始，安装器会报告保留的候选目录，可从中找回中断期间新增的本地文件。测试独立安装时用 `--config-dir` 指定配置目录，并用 `CODEX_RELAY_DATA` 和 `CODEX_RELAY_SOCKET_DIR` 指向该实例的任务数据和套接字。

插件目录内的 `.codex-relay-installed.json` 保留逐文件摘要，`.codex-relay-release.json` 记录版本、提交、`buildId`、安装布局版本 `migrationVersion` 及上一次备份的位置。出现 `activation=pending` 时，打开或重新启动 Antigravity，再运行相同安装命令。出现 `activation=verified` 表示运行中的 worker 已返回当前构建的标识。公开的 0.2.0 worker 缺少此握手，回退后可通过旧版的任务面板核对运行状态。

## 按入口切换

先记录每个实例的数据目录、工作树、服务名、套接字和构建。用 `npm run backup` 按 [备份说明](../README.md#备份与恢复) 保留各自的一致性快照。不要把反重力、DSH、终端和桌面任务库合为一份。

| 入口 | 安装与激活检查 |
| --- | --- |
| 反重力 | 从**当前版本**目录对实际数据和套接字执行 `node scripts/managed-worker.mjs status ag`。托管模式先排空并停止匹配的服务，再用目标发行包 `node scripts/install.mjs`。未托管旧版退出宿主后核对锁。打开项目，核对 `relay_health` |
| DSH | 更新 Web profile 的包引用，使用同一 stateDir，按 `dsh` 管理对应后台。检查原任务与原通知通道 |
| 终端 | `node scripts/install-cli.mjs`，需要时加 `--bin` 和 `--codex`。核对 `relay health --json`、命令实际路径及旧任务 |
| 桌面 | `node scripts/install-codex-desktop.mjs --codex PATH`。macOS 可加 `--macos-app /Applications/ChatGPT.app --panel`，Linux Community 加 `--community --panel`。确认当前 CODEX_HOME 的插件、钩子、启动器与 `skills/list` |
| Gemini | 按 [适配说明](../integrations/gemini/README.md) 从同一构建准备，先目标端再发起端。保留目录、任务、授权、绑定和签收记录。核对共享配置、安装说明、应用内技能及辅助功能 |
| 网页 | 按 [v1](gemini-web.md) 交付四个 SDK 文件和开发样例，先 `hello`，再使用隔离目录实测。与已有 MCP 并行 |

[后台操作说明](resilience.md) 中的 `CODEX_RELAY_DATA` 和 `CODEX_RELAY_SOCKET_DIR` 只用于对应实例。使用 `status`、`stop`、`start` 时始终传同一对绝对路径。0.6.0 的运行协议为 15。各后台完成升级后，核对 `relay ps --json` 的在线来源和 `globalLimit=64`，再用 `relay worktrees --check` 查新旧工作树。旧后台不会占用共享名额，切换期间需控制新提交。CLI 与桌面安装器先暂存经过校验的固定运行目录，切换时暂停接单并等待新健康标识。运行目录在 macOS 的 `~/Library/Application Support/Codex Relay/releases` 或 Linux 的 `~/.local/share/codex-relay-runtime`。保留正在使用的路径。避免让用户服务长期依赖临时解压目录。

随包检查[通用接入指南](entrypoints.md)、`rules/AGENTS.md`、`skills/codex-playbook/SKILL.md`、`src/discussion-review.md`、中英文说明和 `integrations/gemini`。已设置 `CODEX_RELAY_REVIEW_PROMPT` 或 `~/.gemini/config/codex-relay-review.md` 时同步其内容。应用内录入的技能、用户定制文件和当前宿主已缓存的提示需单独核对。

## 回退文件和任务数据

先核对写入、停止对应的托管后台并退出 Antigravity，在 0.6.0 的解压目录运行以下命令。自定义实例应传入安装时的同一配置目录及环境变量。

```sh
node scripts/install.mjs --rollback
```

遇到 `reconciliation` 要先核实写入，再回退到不识别该记录的版本。安装器在快照和锁保护下为旧读取器还原分页清单。其他入口要退回旧读取器时，先停该入口并备份，再在 0.6.0 运行 `node scripts/file-lists.mjs --data DIR --expand`。复核所有任务、回执和写锁后才启动旧端。

回退会核对并恢复上一次切换前的插件，同时保留后续任务。安装器输出升级前的备份目录。目录中的 `backup.json` 记录旧载荷和任务数据库快照，`databases` 列出每份快照的文件名和原始路径。每份快照已经过 SQLite 完整性检查，备份清单也记录其 SHA-256。插件入口和 `plugins/.codex-relay-install` 下的版本目录、备份应一并保留。若旧安装原本就缺少受管文件，安装器会保存现场并在备份中标记，自动回退只接受完整的旧载荷。

需要恢复到某个快照时间点时，先退出所有会写入该任务目录的进程，再将现有的 `tasks.sqlite` 和相邻的 `-wal`、`-shm`、`-journal` 文件一起移至独立备份目录。将选中的快照复制到记录的原始路径并设为仅当前用户可读写。重新打开 Antigravity 并核对历史任务。这样可保留恢复操作之前的完整数据库，供需要时切换回来。

## 构建识别与验证

`dist/runtime-manifest.json` 记录版本、`buildId` 和每个受管文件的 SHA-256。它涵盖宿主命令与配置、钩子、sidecar、MCP 服务端、面板、源码、安装脚本、依赖锁、技能、说明与列入公开清单的适配器。项目私有 profile 和本机任务数据留在安装端。归档另附 `release-provenance.json`，由归档内的运行时清单校验，记录 Git 提交和对应的 `buildId`。独立源码或带本地改动的构建可以通过内容标识区分，提交字段允许为空。

从干净的标签检出后，使用锁文件安装开发依赖并运行以下命令。构建使用 Node.js 22.13 或更高版本，打包使用 Python 3 标准库。核心插件安装脚本只需要 Node.js，运行 Codex、接入用户服务和 Gemini 的依赖按对应入口准备。

```sh
npm ci
npm run build
npm run check:dist
npm run package -- --tag v0.6.0
```

CI 在标签指向的提交上生成一次归档。Ubuntu 和 macOS 各用 Node.js 22.13.0 和 24 核对同一归档的 SHA-256，测试全新安装、从上一公开版本升级与回退，并检查重建产物。四项检查通过后，发布作业复核标签提交及摘要，再使用这份归档。

准备下一次发版时，在源码仓库的 [`.github/previous-release.json`](../.github/previous-release.json) 更新 `tag` 和 `sha256`，分别填入上一公开版本的标签及其正式 `.tar.gz` 归档的 SHA-256。用 `shasum -a 256` 核对已发布的归档，填入 64 位小写十六进制摘要。CI 根据标签推导下载地址，对照记录的摘要校验归档，再将它交给升级与回退测试。

## 依赖审计

定时任务每周对完整锁文件运行 npm audit。分级时保留公告原始严重度，并记录触发条件、所涉依赖链和在受支持平台上的可达性。GHSA-ghv9-86vm-4v8m 的公告严重度是 critical，触发条件涉及 Windows 批处理。0.3.0 在 macOS 与 Linux 构建中也统一锁定修复版本。核查依赖链和公告状态可运行以下命令。

```sh
npm ls cross-spawn
npm audit --include=dev --registry=https://registry.npmjs.org
```
