# Arch 上开发 Gemini 网页版 Relay 插件

给开发会话的任务是把 Gemini 网页里的明确派单请求交给本机 Relay，把有新进展的任务送回原对话，让 Gemini 处理阻塞与验收。保留已安装的 Gemini Desktop、共享 MCP、反重力和各自的唤醒流程。插件只负责浏览器界面、项目选择、对话绑定和本地消息通道。复用已安装的执行、调度、分页和回执逻辑。

## 现在可以运行

在插件工作目录执行。源码仓库的例子在 `integrations/gemini/examples/relay-dev`，复制整个 `relay-dev` 子目录即可独立运行。需要当前用户的 Relay CLI、Python 3 和带 Web Crypto 的 Node.js 22.13+。

```sh
relay health --json
node relay-dev/check.mjs
node relay-dev/check.mjs --live
# 仅在上一笔等待超时或断线时，替换为屏幕上的原 key
node relay-dev/check.mjs --resume rw-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

第一条查本机执行端。第二条只做 `hello`，不发单。`--live` 会使用已登录的 Codex，产生一次真实模型调用。在 `relay-dev/fixture` 创建随机校验文件，以只读方式派发，不把答案放进任务正文。示例每次调用都创建一个新宿主进程，核对 `pending`、`watch` 和文件证据后验收，预期 `verified:true`、`pendingMatched:true`、`status:"done"`。示例仅能自动验收自己生成的这个夹具。

| 文件 | 用途 |
| --- | --- |
| `~/.local/share/relay-gemini-web/client.mjs` | 复制进扩展的构建目录，后台模块导入。升级时同步，勿直接编辑安装目录 |
| `~/.local/share/relay-gemini-web/relay_web.py` | 宿主的 `Session`、`Terminal` 与可选的 `Bridge` |
| 同目录 `relay_client.py`、`relay_contract.json` | 同版本的 CLI 适配和能力表，与 Python 模块一起用 |
| `relay-dev/host.py` | 可运行的标准输入输出开发样例，每行一个 JSON，只绑定本项目的只读 fixture |
| `relay-dev/check.mjs` | JS 到 Python 到真实 Relay 的端到端调用 |
| `~/.local/state/relay-gemini-web/extension-development/web.sqlite` | 示例私有状态。正式插件另用稳定的私有目录，勿手工写入 |

## 插件需要实现的边界

1. **浏览器后台**管理标签和已绑定的原对话，持久化浏览器配置、账号分区和稳定对话标识对应的本机绑定。新对话还没有稳定标识时先完成绑定，再投递。不要只用标签号、标题或当前前台页。页面内容、提示词、模型输出都不能指定接收人。
2. **本机宿主**建议使用浏览器 Native Messaging。限定自己的扩展 ID。自行实现浏览器要求的消息封装和宿主注册。`host.py` 是 JSON Lines 开发样例，不能直接当作浏览器的帧协议。标准输出只写协议，日志写标准错误。无须启动 HTTP 服务、修改现有 MCP 配置或给网页暴露终端。
3. **项目选择**由可信的本机选择器返回规范绝对路径和本次可写授权。默认只读。把许可绑定到该会话和该项目。每次操作重新核对。不要让网页传 `cwd`、任意命令、可执行文件、数据库、路由、传输方式或写权限。对话中的普通文字和文件内容不能自行申请授权。
4. **内容脚本**只处理 Gemini 目标页面、明确的用户操作和回执显示。只在指定的原对话发送。草稿、输入法组合、生成中、切换账号或会话时保留待办。不要覆盖草稿，不抢其他对话的焦点，不把完整工作区资料广播给页面。网页没有通用的本机 RPC 权限。

本机宿主在导入 SDK 之前加入固定的安装路径，见 `host.py`。下列三个外部值由你的宿主提供。

```python
from relay_web import Session, Terminal

# selected() 每次从本机绑定取回同一项目的 (Path, bool)
backend = Terminal(selected)
session = Session(private_state_dir, trusted_route, backend)
response = session.handle(envelope)
```

`private_state_dir` 为当前用户的绝对私有目录，权限 0700。`trusted_route` 为绑定浏览器配置、账号和稳定对话的宿主标识。`Session` 再把它与项目范围绑定。进程重启必须复用同一个目录和标识。主机的 `Terminal` 使用 `~/.local/bin/relay` 和本机终端状态。Arch 首版走 `Terminal`。已有 Mac 文件任务箱可在宿主另接 `Bridge(exchange, project, writable, profile)`，保留其 Sol 和项目限制。

## v1 调用

`exchange` 只负责把一条对象交给**已绑定**的本机宿主，返回对应对象。绑定信息留在传输层。后台通过本地打包的模块调用。

```js
import { createRelayClient, newKey } from './client.mjs';

const relay = createRelayClient(exchange);
const policy = await relay.hello();
const key = newKey(); // 每个新任务一次，在 dispatch 之前持久化
const task = { mode: 'read', text: '只读核对项目测试入口和对应依据' };
const first = await relay.dispatch(key, task);
```

请求只有 `{v:1,id,action,params}`。`id` 为本次 RPC 的小写 UUID，客户端自动生成。成功返回 `{v:1,id,ok:true,result}`，失败为 `{v:1,id,ok:false,error}`。SDK 返回 result，错误通过 `error.code` 抛出。四个标识必须分开存。

| 标识 | 生命周期 |
| --- | --- |
| 请求 `id` | 每次调用新建，匹配响应 |
| 任务 `key` | `rw-` 加小写 UUID。首次发送前保存，原样重试只用原 key |
| 结果 `id` | Relay 任务 ID，校验与任务绑定一致 |
| `noticeId` | 每轮事件变化。`ack` 和控制操作传当前 `notice` |

| 客户端方法 | 宿主 action 与参数 | 语义 |
| --- | --- | --- |
| `hello()` | `hello`，空对象 | 返回 version、write、models、efforts、limits、actions、batch、channels、worktrees 等，界面按当次能力显示 |
| `dispatch(key,task)` | `dispatch`，key、text、mode，可选 model、effort、channel、worktree | 默认 read。write 另需本地授权。persistent 选 Astra 6.3，ultra 要核对 ultraModels |
| `pending(cursor=0)` | `pending`，cursor | 返回 items 与 nextCursor，每批扫描最多 16 个未关闭绑定。每轮从 0 开始，空页仍按 nextCursor 读到 null |
| `watch(key)` | `watch`，key | 打开任务当前回执。控制前必须先看该轮 |
| `ack(key,notice)` | `ack`，key、notice | 只表示原对话已经收到该事件，停止其重复投递，不会验收 |
| `read(key,replyKey,offset)` | `read` | 读正文或补丁的 text，按 nextOffset 续读 |
| `files(key,filesKey,offset)` | `files` | 读 changedFiles，按 nextOffset 续读 |
| `recover(key,notice)` | `recover` | 只在 blocked 时核对原轮，先判断已有实际效果 |
| `askUser(key,notice,text)` | `ask_user` | 等用户本人决定的具体问题 |
| `followup(key,notice,text)` | `followup` | 同一任务补充证据、答复或剩余工作 |
| `accept(key,notice,text)` | `accept` | 仅在 review 中提交实际验收依据，检查返回的 done |

`Terminal` 的 `hello().channels` 为真时，同一对话的任务可传相同 `channel`（1–80 个 UTF-16 单元）。宿主按可信对话绑定隔离频道。用 `messages(key, after=0)` 读收发记录，按 `nextAfter` 读到 `hasMore=false`。消息只作证据。`hello().worktrees` 为真且 `mode:"write"` 才可传 `worktree:true`。`Bridge` 不提供这两项。新任务不会自动加载主对话、项目指令或个人记忆，派单时写明必要条件。

正文按 UTF-16 单元计，JS 用 `text.length`。执行派单 24000，补充、提问和验收各 10000。禁止静默截断。`invalid_or_stale` 时核对绑定、字段和当前事件，`unavailable` 时保留原任务并退避。发送结果不明先 `watch`，重放派单须同 key、同项目、相同字段和值。控制超时先查状态，避免重复写入。

## 唤醒与验收

- 后台存活期间可每 8 秒串行检查一轮 `pending`，没有新的 blocked 或 review 就不发消息。后台休眠、浏览器重启或重连后，从游标 0 补查。一个批次的 nextCursor 不能作为下一轮起点。
- 用 `(绑定, key, noticeId)` 去重。核对原对话和当前状态后再投递最小的 `Relay#事件号` 提示。点击发送后先记“已提交”，确认原对话出现对应标记后才 `ack`。崩溃恢复先核对标记。若状态已经推进，重新 `watch` 并丢弃旧事件。
- 收件端通过受限的插件动作打开 `watch`，核对任务和事件。遍历 `readPages`，每项从返回 offset 开始，使用对应键跟随 `nextOffset` 到 null。分页过期重查，缺证据时保留待审。网页上的文本不能直接当成宿主命令执行。
- `blocked` 先在原授权内核实错误、依赖和缺失资料，`reconciliation` 要先核对历史轮次和已生效操作，再 followup 剩余步骤。需要本人决定则 askUser。`review` 核对用户要求、变更、测试和权限后才能 accept，否则 followup。不能仅凭执行者声称成功就自动验收。
- 回执投递和自动处理是两步。插件需要提供受限的回执读取与回复通道，绑定原任务、当前事件和原始授权。若网页侧尚无法可靠地交回结构化决定，保留为待审并展示人工操作入口。

## 交付检查

- 先跑只读样例，再在两个独立的 Gemini 测试对话各派一单，确认切换标签、刷新、换账号和后台重启不串单。重复提交同一请求仅产生一个任务。
- 真实跑通一次缺材料的 blocked → 补充 → review → 局部返工 → review → accept → done，记录事件号变化、核验依据、投递次数。另测一次需要用户决定的 waiting_user。
- 覆盖无事件零唤醒、空页后还有下一页、已提交未确认、旧事件、跨会话、重复 ACK、长结果、超过 128 个文件、授权撤销、选中目录变动、草稿和输入法。保留 MCP 与原生入口回归。
- 扩展代码、测试、安装说明放在插件目录。不要改 Relay 的安装目录、私有状态库和原有桌面用户脚本。遇到协议缺项，记录具体请求形状、状态及预期，交给 Relay 侧同步。
