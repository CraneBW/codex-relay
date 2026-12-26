import { localEndpoint } from '../src/local-endpoint.mjs';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readStdin } from './stdin.mjs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , mode] = process.argv;
const profile = realpathSync(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')));
const hash = value => createHash('sha256').update(value).digest('hex');
const suffix = hash(profile).slice(0, 16);
const directory = localEndpoint('desktop', profile);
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
  await runHook(JSON.parse(await readStdin()));
} else throw Error('用法为 codex-desktop.mjs worker、mcp、hook 或 bridge。');

async function runHook(event) {
  const name = event.hook_event_name;
  const pre = name === 'PreToolUse';
  const shared = process.env.CODEX_RELAY_COMMUNITY_SESSION === desktopSocket;
  const alert = message => ({ decision:'block', reason:message });
  let response = {};
  if (event.hook_event_name === 'SessionStart') {
    const { collaborationGuide, discussionReadGuide, patchGuide, receiverGuide, resumeGuide, hostGuide } = await import('../src/prompt-scope.mjs');
    const guide = '按用户要求用 relay_dispatch 派单，指定 Astra 6.3 时传 model=gpt-6.3-astra。用 relay_discuss 只读讨论，默认 Astra 6.3 / max，effort 可选。' +
      '规划模式只能明确指定 mode=read 派本机只读任务，只查结果，不执行控制操作。桌面讨论由主对话直接负责。' +
      '已有工作树直接传绝对路径 cwd，省略 worktree。worktree=true 会另建副本。' +
      collaborationGuide + resumeGuide + discussionReadGuide + patchGuide + receiverGuide +
      (shared ? '交付与阻塞回到原对话，空闲时会自动唤醒。' : '当前轮需要结果时用 relay_wait(id) 等到交付或阻塞，单次最多 18 秒。') +
      '等待超时后若仍在运行，继续等或处理其他工作。面板用 relay_board。';
    console.log(JSON.stringify({ hookSpecificOutput:{ hookEventName:'SessionStart', additionalContext:hostGuide(guide) } }));
    return;
  }
  if (!pre && (shared || !['UserPromptSubmit','PostToolUse'].includes(name))) return;
  try {
    const { session_id:session, cwd } = event;
    if (process.env.CODEX_RELAY_NEEDS_DESKTOP === '1' && !shared)
      throw Error('请从应用菜单启动已接入 Relay 的 ChatGPT Community，再在本地 Codex 对话中派单。');
    if (typeof session !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session) ||
        typeof cwd !== 'string' || !isAbsolute(cwd))
      throw Error('Codex 桌面未提供可恢复的原对话 ID 或绝对工作目录。');
    const origin = session;
    // Only host-provided mounts enter the signed context. The tool input is untrusted.
    const mounts = event.runtime_workspace_roots ?? event.workspace_roots;
    const roots = [...new Set([cwd, ...(Array.isArray(mounts)
      ? mounts.filter(p => typeof p === 'string' && isAbsolute(p)) : [])])].slice(0, 100);
    const { signPayload } = await import('../src/context-proof.mjs');
    const desktopReadOnly = event.permission_mode === 'plan';
    const hostProof = signPayload(join(directory, 'context.key'), [origin, roots, 'desktop-reply', replyRoute, desktopReadOnly]);
    const context = { origin, roots, replyRoute, desktopReadOnly, hostProof };
    if (!pre) {
      const additionalContext = await desktopReceipt(event, context);
      if (additionalContext) response = { hookSpecificOutput:{ hookEventName:name, additionalContext } };
    } else response = { hookSpecificOutput:{
      hookEventName:'PreToolUse', permissionDecision:'allow',
      updatedInput:{ ...event.tool_input, ...context },
    } };
  } catch (e) {
    if (pre) response = alert('Codex Relay 后台或会话上下文不可用。' + e.message);
  }
  console.log(JSON.stringify(response));
}

async function desktopReceipt(event, context) {
  const post = event.hook_event_name === 'PostToolUse';
  let id;
  if (post) {
    if (event.tool_name?.endsWith('relay_control') && event.tool_input?.action !== 'resume') return;
    let result = event.tool_response;
    if (typeof result === 'string') result = JSON.parse(result);
    if (result?.isError) return;
    id = result?.structuredContent?.id ?? result?.id ?? event.tool_input?.id;
    if (!id && result?.content?.[0]?.text) id = JSON.parse(result.content[0].text).id;
    if (!id) return;
  }
  const { WorkerClient } = await import('../src/worker-client.mjs');
  const client = new WorkerClient(join(directory, 'events.sock'));
  const signal = AbortSignal.timeout(post ? 890000 : 1200);
  try {
    if (post) {
      for (;;) {
        const task = await client.request('desktopWait', { ...context, id }, signal);
        if (!['queued','starting','running','stopping'].includes(task.status)) break;
      }
    }
    return (await client.request('desktopInbox', { ...context, id }, signal)).context;
  } finally { client.close(); }
}
