import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , mode] = process.argv;
const profile = realpathSync(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')));
const hash = value => createHash('sha256').update(value).digest('hex');
const suffix = hash(profile).slice(0, 16);
const directory = join('/tmp', 'codex-relay-desktop-' + process.getuid() + '-' + suffix);
const replyRoute = 'c-' + suffix.slice(0, 8);
const data = join(profile, 'codex-relay-desktop');
const desktopSocket = process.env.CODEX_RELAY_DESKTOP_SOCKET || join(data, 'app-server.sock');
Object.assign(process.env, {
  CODEX_RELAY_DESKTOP_SOCKET:desktopSocket, CODEX_RELAY_DATA:data, CODEX_RELAY_SOCKET_DIR:directory, CODEX_RELAY_REPLY_ROUTE:replyRoute,
});
const root = fileURLToPath(new URL('../', import.meta.url));
if (mode === 'bridge') {
  const { runDesktopCli } = await import('./codex-desktop-bridge.mjs');
  await runDesktopCli(process.env.CODEX_RELAY_DESKTOP_CODEX,process.argv.slice(3),desktopSocket);
} else if (mode === 'worker') {
  await import('../sidecars/events/worker.mjs');
} else if (mode === 'mcp') {
  process.argv[1] = join(root, 'dist', 'server.cjs');
  await import('../dist/server.cjs');
} else if (mode === 'hook') {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const pre = event.hook_event_name === 'PreToolUse';
  const alert = message => ({ decision:'block', reason:message });
  const guide = '明确要求派给 Codex CLI 时用 relay_dispatch，记录任务 ID。独立任务可并行。交付和阻塞会进入原对话，空闲时会自动唤醒。验收先用 relay_inspect(review: true, expectedNotice)，核对后用 relay_control(accept)，阻塞用 acknowledge。已处理或过期事件直接忽略。续跑沿用原 ID。用 relay_board 打开任务面板。';
  let response = {};
  if (event.hook_event_name === 'SessionStart') {
    console.log(JSON.stringify({ hookSpecificOutput:{ hookEventName:'SessionStart', additionalContext:guide } }));
    process.exit(0);
  }
  if (!pre) process.exit(0);
  try {
    const { session_id:session, cwd } = event;
    if (process.env.CODEX_RELAY_NEEDS_DESKTOP === '1' && process.env.CODEX_RELAY_COMMUNITY_SESSION !== desktopSocket)
      throw Error('请从应用菜单启动已接入 Relay 的 ChatGPT Community，再在本地 Codex 对话中派单。');
    if (typeof session !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session) ||
        typeof cwd !== 'string' || !isAbsolute(cwd))
      throw Error('Codex 桌面未提供可恢复的原对话 ID 或绝对工作目录。');
    const origin = session;
    const roots = [cwd];
    const { signPayload } = await import('../src/context-proof.mjs');
    const desktopReadOnly = event.permission_mode === 'plan';
    const hostProof = signPayload(join(directory, 'context.key'), [origin, roots, 'desktop-reply', replyRoute, desktopReadOnly]);
    const context = { origin, roots, replyRoute, desktopReadOnly, hostProof };
    response = { hookSpecificOutput:{
      hookEventName:'PreToolUse', permissionDecision:'allow',
      updatedInput:{ ...event.tool_input, ...context },
    } };
  } catch (e) {
    response = alert('Codex Relay 后台或会话上下文不可用。' + e.message);
  }
  console.log(JSON.stringify(response));
} else throw Error('用法为 codex-desktop.mjs worker、mcp、hook 或 bridge。');
