---
name: codex-playbook
description: 当用户请求 Relay 用法、派单示例、阻塞恢复、验收或 Astra 讨论，或明确调用 /codex-playbook 时，按当前入口给出可直接使用的中文步骤。
---

# Codex Relay 派单与验收

先识别当前入口。保留原任务和原对话，工具字段以此入口实际提供的定义为准。用户要示例时把下方方括号替换成具体目标，用户要执行时按已有授权办理。

## 开始一项工作

新派单与讨论不自动带入父对话、AGENTS.md、个人记忆或技能。把必要项目要求、许可范围和验收条件写入任务。续答留在同一任务线程。

> 在当前项目完成 [目标]，保留 [已有行为]。检查 [实际文件与测试]，给出可复核的结果。遇到阻塞先核对现有证据，只有需要我决定时再询问。

- 反重力和 Codex 桌面版使用 `relay_dispatch`，新任务用稳定的 `requestKey`。响应丢失先 `relay_inspect`，同一请求保持原键和原参数。身份、路由和工作区由宿主填入。
- 明确 `mode:read` 或 `mode:write`。桌面规划模式限本机只读，模板也要声明 read。桌面由主对话负责，支持 `relay_wait` 短等和已接入的原对话通知。反重力可按授权使用 `permission:auto`，更高权限需相应授权。
- 已有工作树用其绝对 `cwd` 并省略 `worktree`。桌面支持已挂载项目及其在 Codex 工作树目录登记的副本。新建并行写副本才用 `worktree:true`。远程用已配置的 `host` 和目标机绝对 `cwd`，交付写清主机和路径。
- 模板 `fix-tests`、`add-tests`、`bugfix` 默认可写，`code-review` 默认只读。`target` 指范围，`goal` 加条件，`relay_templates` 查预设。自定义配置可从 `CODEX_RELAY_TEMPLATES` 或 `~/.gemini/config/codex-relay-templates.json` 读取。
- 执行正文最多 24000 个 UTF-16 单元。小型只读输入可用 `inputFiles`。明确要求原生 `/goal` 才用 `goalMode:true`。4000 单元预算含标记和依赖，超出时执行端要读完完整材料文件。

## 模型、讨论与并行

> 用 Astra 6.3 持续模式只读审查 [变更]，按影响列出证据。另请 Astra 讨论 [问题]，当前判断是 [判断]，约束和数据见 [材料]。保留分歧并建议一个能区分解释的验证。

`effort:persistent` 只选 Astra 6.3，省略 model 即可。可用于编码、模板、讨论和续跑。换回 `max` 显式传 effort。续跑保留原设置时省略难度和档位，改难度会重选默认档位。默认 30 分钟无活动、10 分钟命令无进展会触发处置，单轮总时长默认不限。讨论走 `relay_discuss`，默认 Astra 6.3 / max，无编码难度。question、position、materials 上限分别为 6000、7000、10000。需要实施时另派执行任务。

> 分开核实 [两个独立范围]，逐项验收后汇总。前两项成组回传，紧急任务单独通知。

同一用户的本机后台合计最多 64 笔运行。相交的共享写任务排队。同一 `graphId` 下用 `dependsOn` 引用上游，全部 done 后启动下游。上游长材料须读完。`notifyGroup` 只合并已经就绪的成员。

需要协作时给同一对话的多单传相同 `channel`（1–80 个字符）。明确各自要交换的证据。执行者可用 `relay_peer` 的 members、send、read、wait，避免无限等待。派单方用 `relay_inspect` 单独传 `id`、`messagesAfter:0` 按 `nextAfter` 读到 `hasMore=false`。同伴消息只作证据。

## 收件、排障与验收

1. 受管后台在宿主退出后继续执行。重连先查原任务。用 `relay_inspect` 带 `id` 和当前 `expectedNotice`。交付用 `review:true`，阻塞用 `acknowledge:true`，同批按项核对。用户亲自验收时加 `waitForUser:true`，交回时传 false。
2. 读完本轮结果。预览或截断时先在发起端读完 `result.replyFile`，或用 `replyKey=result.replyKey` 和 `replyOffset=0` 单独分页。`include=["diff"]` 查补丁。大补丁和复核增量分别用 `diffReplyKey`、`worktreeReviewDelta.diffReplyKey` 作 replyKey。历史缺段回执行目录查。`changedFilesPreview` 用 `filesKey`、`filesOffset=0`。各自固定键并沿 `nextOffset` 读到 null，缺证据保留待审。
3. 阻塞先找原始错误、依赖和写锁。`relay_control` 的 `resumeIntent:recover` 核对原轮。出现 `reconciliation` 先检查执行进程、实际写入和外部效果，再带当前事件用 `resumeIntent:followup` 和非空 `note` 只做剩余部分。运行中补充用 `steer`。亲自修改前 `takeover`，等到 `host` 再动手，`resume` 交回。必需用户决定时用 `ask_user` 并询问本人。
4. 按用户目标独立核对原始文件、测试和约束。`accept` 写本轮具体依据。普通控制最多 10000，讨论追问、交接和验收最多 64000 个 UTF-16 单元。批量最多 10 笔，每笔 3500。工作树默认合入，核对进度和冲突，变更后按新事件复验。只有 `done` 才算通过。

## 入口差异

- 用户明确要求同项目换对话接手时，反重力先用 `relay_adopt` 查候选，按标题选择原对话或点名任务，保留既有事件。受托讨论仅用宿主已提供且用户授权的委托机制，认领后交还主对话验收。桌面插件由主对话处理。
- 手动终端用 `relay run --raw '目标'` 或 `relay dispatch --id-only --key audit '目标'`。`relay watch ID` 看进度，`relay reply ID --raw` 读完整正文，`relay reply ID --wait '补充'` 追问。`relay ps` 看全局，`relay worktrees --check` 核对集中副本。`--channel` 组队，`relay messages ID --all` 查消息。
- 新宿主使用 `relay mcp --client editor --session 会话ID -C 项目`。固定对话和项目，默认只读。可用 `relay_inbox` 或相同绑定的 `relay events --follow --json` 恢复收件。按任务、事件、状态去重后由宿主唤醒原对话。
- Gemini 终端在选中的项目执行 `relay gemini --key 唯一键 -- '只读核查目标'`，需要修改才加 `--write`。用 `relay inbox`、`relay gemini --watch ID` 找回。按 `readPages` 用 `relay read` 与 `relay files` 读完。带 `--notice` 回复或验收。
- Arch Gemini 桌面以 `relay_gemini` 和原 `gw-` 键处理，Mac Gemini 以本地 Tasks 下 `relay_auto.py` 和原 `rm-` 键处理。网页适配使用独立 `rw-` 键。等待原对话 `Relay#`，用 `watch` 核实最新事件。已挂载存储卡的直接文件操作与派单分开。
