import { createHash, randomUUID } from 'node:crypto';
import { collaborationGuide, discussionReadGuide, patchGuide, receiverGuide, resumeGuide, hostGuide } from './prompt-scope.mjs';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { trackDshAdoption } from './dsh-adoption.mjs';
import { mountDshBoard } from './dsh-board.mjs';
import { signContext } from './context-proof.mjs';
import { lockDirectory, prepareSocketDirectory } from './ipc.mjs';
import { routeUnavailable, startNoticeSender } from './notice-transport.mjs';
import { installedBuild, probeWorker } from './runtime-health.mjs';
import { relayTools, taskId } from './tool-specs.mjs';
import { WorkerClient } from './worker-client.mjs';
import { announceRoute, ensureService, hostMode } from './worker-service.mjs';

export const name = 'codex-relay';
export const inject = ['agents', 'tools', 'subprocess', 'sessionPersistence', 'systemPrompt', 'connection'];

const root = fileURLToPath(new URL('../', import.meta.url));
const workerDir = join(root, 'sidecars', 'events');
const digest = value => createHash('sha256').update(value).digest();
const defaultState = () => resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), 'codex-relay');
const options = z.strictObject({ stateDir:z.string().refine(isAbsolute).optional() });
const permissionKeys = { sandbox:true, approvalPolicy:true };
const permission = z.enum(['default', 'full']).optional().describe('默认按任务模式选择沙盒。用户明确授权时，可写任务可用 full 解除 Codex 沙盒与审批限制。');
const controls = z.enum(['steer','takeover','resume','ask_user','accept','cancel']);
const schemas = {
  dispatch:z.strictObject(relayTools.dispatch.shape).omit(permissionKeys).extend({ permission }),
  templates:z.strictObject({}),
  adopt:z.strictObject({ id:taskId.optional(), scope:z.literal('conversation').optional(),
    sourceTitle:z.string().trim().min(1).max(260).optional() }),
  inspect:z.strictObject(relayTools.inspect.shape).omit({ discussionLimit:true, discussionOffset:true }),
  control:z.strictObject(relayTools.control.shape).omit({ ...permissionKeys, delegate:true }).extend({ action:controls, permission }),
};
const descriptions = {
  dispatch:'把明确的目标、相关材料与验收条件交给 Codex。常用任务可传 template。执行路径明确时可用较低的 effort。收到回执后等待通知唤醒。',
  templates:relayTools.templates.description,
  adopt:'用户明确说「查看之前派出去的任务」时，传 scope: conversation 接管同项目的旧 DSH 对话。多个候选时请用户用「接管『完整标题』」选择，再传 sourceTitle。用户明确要求接管具体任务时，逐张传 id。省略全部参数只查候选，不接管。',
  inspect:relayTools.inspect.description,
  control:'在原执行端的 Codex 会话 resume 或 steer。accept 前逐项核对当前结果，带同一 expectedNotice 和实际依据。已核对的多笔结果可一起用 items 提交。takeover 等 Codex 停止后交出工作区，ask_user 标记等待用户，cancel 取消。续跑时可调整模型、思考等级和 permission。',
};

const dispatchGuide = [
  collaborationGuide, discussionReadGuide, patchGuide, receiverGuide, resumeGuide,
  'DSH 支持编码派单，不提供直接发起 Astra 讨论和子代理交接。只读会话仅派本机 mode=read 任务，不能续跑或验收写任务和 SSH 任务。',
  '用 relay_dispatch 给出目标、必要证据、约束和通过条件。默认当前目录。SSH 用别名和远端绝对路径。执行路径清楚时可降低模型档或 effort。仅需集中回看时共用 notifyGroup。',
  '交付和阻塞会唤醒负责对话。按通知用当前 expectedNotice 核对，确认后验收，续跑沿用任务 ID。',
  '用户在新对话明确要求查看或接手旧任务时用 relay_adopt。接手原对话用 scope: conversation，有多个候选时按标题消歧。接手单笔用 id。',
].join('\n');

function originFor(sessionId) {
  // DSH also permits non-UUID session IDs. Keep the mapping deterministic and
  // namespace it before giving Relay an ID that fits its existing store.
  const bytes = digest('codex-relay:dsh\0' + sessionId).subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

async function receiveNotice(ctx, target, text, signal) {
  signal.throwIfAborted();
  const agent = ctx.agents.list().find(candidate => originFor(candidate.id) === target);
  if (!agent) throw Object.assign(Error('原 DSH 对话尚未加载，重新打开该对话后会继续投递。'), { code:routeUnavailable });
  // Steer wakes an idle agent and gives a busy agent the notice at its next
  // model step. A follow-up waits behind the user's queued prompts.
  agent.steer({
    id:randomUUID(), role:'user',
    source:{ kind:name, form:'notice', summary:'Codex Relay 通知' },
    content:[{ type:'text', text }],
  });
  await ctx.sessionPersistence.flush();
}

function createRuntime(ctx, stateDir) {
  const mode = hostMode(true);
  mkdirSync(stateDir, { recursive:true, mode:0o700 });
  const state = lstatSync(stateDir);
  if (!state.isDirectory() || state.uid !== process.getuid() || (state.mode & 0o077))
    throw Error('DSH Relay 任务目录须为当前用户独享的目录。');
  stateDir = realpathSync(stateDir);
  const suffix = digest(stateDir).toString('hex').slice(0, 16);
  const directory = join('/tmp', 'codex-relay-dsh-' + process.getuid() + '-' + suffix);
  const route = 'h-' + suffix.slice(0, 8);
  const socket = join(directory, 'events.sock');
  const key = join(directory, 'context.key');
  const client = new WorkerClient(socket, root);
  const lifetime = new AbortController();
  let ownership, stopSender, child;

  async function release() {
    const ownedChild = child;
    child = undefined;
    try {
      await stopSender?.();
    } finally {
      stopSender = undefined;
      try {
        ownedChild?.terminate();
        await ownedChild?.done.catch(() => {});
      } finally {
        ownership?.close();
        ownership = undefined;
      }
    }
  }

  const ready = (async () => {
    const signal = lifetime.signal;
    try {
      const { buildId } = installedBuild(root);
      if (!buildId) throw Error('找不到 Relay 构建清单，请先构建项目。');
      prepareSocketDirectory(directory);
      ownership = lockDirectory(directory, 'n-' + route + '.sqlite');
      if (!ownership) throw Error('已有 DSH 进程使用这个 Relay 任务目录。');
      stopSender = await startNoticeSender(route, {
        directory, deliver:(target, text, signal) => receiveNotice(ctx, target, text, signal),
      });
      signal.throwIfAborted();
      let observation = await ensureService({ root, profile:'dsh', data:stateDir, directory, signal,
        mode, warn:message => ctx.logger.warn(message) }) ?? await probeWorker(socket, signal);
      signal.throwIfAborted();
      if (observation.status === 'offline') {
        child = ctx.subprocess.spawn({
          argv:[process.execPath, join(workerDir, 'worker.mjs')], cwd:workerDir,
          env:{ CODEX_RELAY_DATA:stateDir, CODEX_RELAY_SOCKET_DIR:directory, CODEX_RELAY_REPLY_ROUTE:route },
          stdio:{ stdin:'pipe', stdout:'inherit', stderr:'inherit' }, graceMs:10000,
        });
        child.stdin?.end();
        const exited = child.done.then(() => { throw Error('DSH Relay 后台在就绪前退出。'); });
        void exited.catch(() => {});
        const deadline = Date.now() + 12000;
        do {
          await Promise.race([exited, delay(80, undefined, { signal })]);
          observation = await probeWorker(socket, signal);
        } while (observation.status === 'offline' && Date.now() < deadline);
      }
      signal.throwIfAborted();
      if (observation.runtime?.buildId !== buildId)
        throw Error('DSH Relay 后台未就绪或构建不一致。请重新打开使用此任务目录的 DSH。');
      if (observation.runtime.capabilities?.includes('notice.routeReady'))
        await announceRoute(directory, route, signal);
    } catch (error) {
      await release();
      throw error;
    }
  })();
  void ready.catch(error => {
    if (!lifetime.signal.aborted) ctx.logger.warn('Codex Relay: ' + error.message);
  });
  ctx.effect(() => async () => {
    lifetime.abort();
    client.close();
    await ready.catch(() => {});
    await release();
  });
  return { ready, client, route, key };
}

async function requireReadOnly(runtime, method, args, context, signal) {
  if (args.permission === 'full') throw Error('当前 DSH 会话为只读，无法使用 full 权限。');
  if (method === 'dispatch') {
    if (args.mode !== 'read' || args.host && args.host !== 'local') throw Error('当前 DSH 会话为只读。可派本机只读核查。');
  } else if (method === 'control' && ['accept','resume','steer'].includes(args.action)) {
    const ids = args.items ? args.items.map(item => item.id) : [args.id];
    const tasks = await Promise.all(ids.map(id => runtime.client.request('inspect', { id, ...context, include:[] }, signal)));
    if (tasks.some(task => task.mode !== 'read' || task.host))
      throw Error('当前 DSH 会话为只读，无法继续或验收这个写入或 SSH 任务。');
  }
}

export function apply(ctx, config = {}) {
  const { stateDir = defaultState() } = options.parse(config);
  const runtime = createRuntime(ctx, stateDir);
  mountDshBoard(ctx, runtime, root);
  const adoption = trackDshAdoption(ctx);
  ctx.systemPrompt.section({ name:'tool:codex-relay', order:107, text:hostGuide(dispatchGuide) });
  for (const [method, schema] of Object.entries(schemas)) {
    const { $schema, ...parameters } = z.toJSONSchema(schema, { target:'draft-7', io:'input' });
    ctx.tools.register({
      name:'relay_' + method, description:descriptions[method], parameters,
      output:{ schema:{ type:'object' }, render:(_, value) => [{ type:'text', text:JSON.stringify(value) }] },
      async execute(value, { agent, signal }) {
        const args = schema.parse(value);
        if (!agent?.id || ctx.agents.get(agent.id) !== agent) throw Error('Codex Relay 需要当前 DSH 对话。');
        await runtime.ready;
        signal.throwIfAborted();
        if (method === 'templates') return runtime.client.request(method, args, signal);
        const cwd = agent.session.header.cwd;
        if (!cwd || !isAbsolute(cwd)) throw Error('请在 DSH 中打开项目目录后使用 Codex Relay。');
        const roots = [cwd];
        const origin = originFor(agent.id);
        const { route:replyRoute, key } = runtime;
        const context = { origin, roots, replyRoute, hostProof:signContext(key, origin, roots, replyRoute) };
        if (method === 'adopt') {
          const adoptionProof = adoption(agent.session, args, context, key);
          return runtime.client.request(method, { ...args, ...context, adoptionProof }, signal);
        }
        if (ctx.get('sandboxPolicy')?.resolve({ session:agent.session }).mode === 'read-only')
          await requireReadOnly(runtime, method, args, context, signal);
        return runtime.client.request(method, { ...args, ...context }, signal, { compact:true });
      },
    });
  }
}
