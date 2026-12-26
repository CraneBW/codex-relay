import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { codingProfile, discussionProfile, sessionPermission } from '../models.mjs';
import { clip, now } from '../store.mjs';
import { inside, realWorkspacePath } from '../paths.mjs';
import { requireDirectChild } from '../lineage.mjs';
import { renderTemplate } from '../templates.mjs';
import { linkedDesktopWorkspace, worktreeDestination, worktreeRepo } from '../worktrees.mjs';
import { executionHost, remoteCwd, sessionTitle } from '../execution.mjs';
import { executionText } from '../prompt-scope.mjs';
import { dispatcherLabel, isDesktopReplyRoute, validEntryName } from '../reply-route.mjs';
import { checkedChannel, membership } from '../peers.mjs';
import { checkedInputFiles } from '../task-inputs.mjs';
import { discussionHost } from './discussion.mjs';
import { checkedNotifyGroup, owner, taskPermission } from './task.mjs';
import { timeoutKeys, timeoutOptions } from './timeouts.mjs';

export function checkDesktopLink(root, cwd) {
  return linkedDesktopWorkspace(root, cwd, process.env.CODEX_HOME || join(homedir(), '.codex'));
}

function checkedCwd({ cwd:value, roots, replyRoute, entry }) {
  const desktop = isDesktopReplyRoute(replyRoute);
  const host = dispatcherLabel({ replyRoute, entry });
  if (!Array.isArray(roots) || !roots.length) throw Error(host + '当前对话没有挂载工作目录。');
  const path = value || (desktop || roots.length === 1 ? roots[0] : '');
  if (!isAbsolute(path)) throw Error('请指定当前项目中的绝对工作目录。');
  const cwd = realWorkspacePath(path);
  if (statSync(cwd).isDirectory()) {
    const mounted = roots.flatMap(r => {
      try { return isAbsolute(r) ? [realWorkspacePath(r)] : []; } catch { return []; }
    });
    if (mounted.some(r => inside(r, cwd))) return { cwd };
    if (desktop) {
      const desktopLinkRoot = mounted.find(root => checkDesktopLink(root, cwd));
      if (desktopLinkRoot) return { cwd, desktopLinkRoot };
    }
  }
  throw Error('派单目录必须位于当前' + host + '对话挂载的工作区' + (desktop
    ? '，或该工作区内仓库已登记的 Codex 工作树。请检查 cwd 和 git worktree list。' : '。'));
}

export const dispatch = {
  resolveDependencies(keys, origin, id, requestKey) {
    const ids = new Set();
    for (const key of keys) {
      const upstream = this.store.tasks.get(key) || this.store.ownedRequest(origin, key);
      if (upstream?.id === id || (!upstream && key === requestKey)) throw Error('前置依赖不能指向任务自身。');
      if (upstream?.origin !== origin) throw Error('前置依赖必须是当前对话内已存在的任务：' + key);
      ids.add(upstream.id);
    }

    const path = new Set([id]), visited = new Set();
    const stack = [...ids].map(upstream => [upstream, false]);
    while (stack.length) {
      const [upstream, returning] = stack.pop();
      if (returning) { path.delete(upstream); visited.add(upstream); continue; }
      if (path.has(upstream)) throw Error('前置依赖不能成环。变更已派发任务需要新的 requestKey。');
      if (visited.has(upstream)) continue;
      path.add(upstream);
      stack.push([upstream, true]);
      for (const parent of this.store.tasks.get(upstream)?.dependsOn || []) stack.push([parent, false]);
    }
    return [...ids];
  },

  async dispatch(a, discussion = false) {
    const dispatched = new Date();
    const origin = owner(a), host = executionHost(a.host);
    const entry = process.env.CODEX_RELAY_TERMINAL === '1' && validEntryName(a.entry) ? a.entry : undefined;
    const { cwd, desktopLinkRoot } = host ? { cwd:remoteCwd(host, a.cwd) } : checkedCwd(a);
    const templated = !discussion && a.template !== undefined;
    if (templated) a = renderTemplate(a);
    const template = templated ? a.template : null;
    const mode = discussion ? 'read' : a.mode || 'write';
    const inputFiles = checkedInputFiles(a.inputFiles);
    if (inputFiles.length && (mode !== 'read' || discussion || a.goalMode))
      throw Error('inputFiles 仅用于普通只读 Codex 派单。');
    const kind = discussion ? 'discussion' : 'execution';
    const question = executionText(a.question), position = executionText(a.position), materials = executionText(a.materials);
    const goal = discussion ? [question, discussionHost(a) + '的初步判断或疑点', position,
      ...(materials ? ['可核对的材料', materials] : [])].join('\n') : executionText(a.goal);
    if (discussion && (!question?.trim() || !position?.trim())) throw Error('讨论需要明确的问题和发起方自己的判断或疑点。');
    if (!a.title?.trim() || !goal?.trim() || !a.requestKey?.trim())
      throw Error('派单需要标题、任务和唯一 requestKey。');
    if (a.goalMode && discussion) throw Error('原生 /goal 仅用于 Codex 执行派单。');
    const title = clip(a.title, 160);
    if (!['write', 'read'].includes(mode)) throw Error('无效的工作区模式。');
    if (a.worktree !== undefined && typeof a.worktree !== 'boolean') throw Error('worktree 必须是布尔值。');
    const worktree = a.worktree === true;
    if (worktree && (discussion || mode !== 'write')) throw Error('worktree: true 仅用于 relay_dispatch 的 write 任务。');
    if (worktree && host) throw Error('SSH 派单使用目标机的指定目录。请省略 worktree。');
    const access = taskPermission(a, mode, discussion);
    const timeouts = timeoutOptions(a);
    const notifyGroup = checkedNotifyGroup(a.notifyGroup);
    const channel = checkedChannel(a.channel);
    const initialDelegate = discussion ? a.delegate ?? null : null;
    const initialDelegateOrigin = discussion ? a.delegateOrigin ?? null : null;
    if (initialDelegate && initialDelegateOrigin) throw Error('delegate 与 delegateOrigin 只能传一个。');
    let known = this.store.dispatchReceipt(origin, a.requestKey);
    if (initialDelegateOrigin && !known) {
      await requireDirectChild(origin, initialDelegateOrigin);
      if (this.closing) throw Error('Relay 后台正在关闭，进度已保存。');
      known = this.store.dispatchReceipt(origin, a.requestKey);
    }
    // A retry of an implicit 6.2 discussion must still match its original receipt after upgrade.
    const { model, effort, difficulty } = discussion
      ? discussionProfile(a, known?.kind === 'discussion' ? { model:known.initialModel ?? known.model } : undefined)
      : codingProfile(a.difficulty, a.effort, undefined, a.model);
    const id = known?.id || randomUUID();
    const transferred = !!known && known.origin !== origin;
    const graphId = a.graphId ?? null, graphTitle = a.graphTitle ?? null, nodeLabel = a.nodeLabel ?? null;
    const parentIds = new Set(known?.dependsOn ?? []);
    const dependencyKeys = a.dependsOn || [];
    const recordedKeys = new Map(known?.dependencyKeys ?? []);
    // A previously admitted parent can move independently. A retry still refers to the
    // same initial edges, including request-key aliases used in the dispatching chat.
    const retryParents = known && [...new Set(dependencyKeys.map(key => parentIds.has(key) ? key :
      recordedKeys.get(key) ?? this.store.dispatchReceipt(origin, key)?.id))];
    const originalEdges = retryParents && retryParents.length === parentIds.size && retryParents.every(id => parentIds.has(id));
    if (transferred && !originalEdges) throw Error('这个 requestKey 的前置依赖不同。变更任务参数需要新的 requestKey。');
    const dependsOn = originalEdges ? retryParents : this.resolveDependencies(dependencyKeys, origin, id, a.requestKey);
    if (known) {
      if ((known.channel ?? null) !== channel) throw Error('原派单的通信频道不同。变更频道需要新的 requestKey。');
      if (!!known.worktree !== worktree) throw Error('这个 requestKey 的首次 worktree 设置不同。变更设置需要新的 requestKey。');
      const originalParents = known.dependsOn || [];
      const legacyAccess = sessionPermission({ mode:known.mode });
      if (access.sandbox !== (known.initialSandbox ?? legacyAccess.sandbox) ||
          access.approvalPolicy !== (known.initialApprovalPolicy ?? legacyAccess.approvalPolicy))
        throw Error('这个 requestKey 的首次派单权限不同。变更派单权限需要新的 requestKey。');
      if ((known.initialDelegate ?? null) !== initialDelegate || (known.initialDelegateOrigin ?? null) !== initialDelegateOrigin)
        throw Error('这个 requestKey 的首次委托参数不同。变更委托需要新的 requestKey。');
      if (timeoutKeys.some(key => known.initialTimeouts?.[key] !== timeouts[key]))
        throw Error('这个 requestKey 的首次超时配置不同。变更派单超时需要新的 requestKey。');
      if ((known.initialNotifyGroup ?? null) !== notifyGroup)
        throw Error('这个 requestKey 的首次回传组不同。变更派单需要新的 requestKey。');
      const originalInputs = known.inputFiles ?? [];
      if (originalInputs.length !== inputFiles.length || inputFiles.some((file, i) => originalInputs[i] !== file))
        throw Error('这个 requestKey 的首次输入文件不同。变更派单需要新的 requestKey。');
      const dispatchCwd = known.recoveryWorktree?.originalCwd ?? known.cwd;
      if ((known.kind ?? 'execution') !== kind || (known.template ?? null) !== template ||
          !!known.goalMode !== (a.goalMode === true) ||
          (templated && (known.title !== title || known.initialDifficulty !== difficulty)) ||
          (known.host ?? null) !== host || dispatchCwd !== cwd || this.store.readGoal(known) !== goal || known.mode !== mode ||
          (known.initialModel ?? known.model) !== model ||
          (known.initialEffort ?? known.effort) !== effort || (known.graphId ?? null) !== graphId ||
          (known.graphTitle ?? null) !== graphTitle || (known.nodeLabel ?? null) !== nodeLabel ||
          originalParents.length !== dependsOn.length || dependsOn.some(parent => !originalParents.includes(parent)))
        throw Error('这个 requestKey 已用于另一个任务。变更任务参数需要新的 requestKey。');
      return transferred ? { id, requestKey:a.requestKey, transferred:true } : this.store.view(known);
    }
    const dependencyAliases = dependencyKeys.filter(key => !this.store.tasks.has(key));
    const t = { id, origin, host, cwd, title, goal, requestKey: a.requestKey, graphId, graphTitle, nodeLabel, dependsOn,
      ...(inputFiles.length ? { inputFiles } : {}),
      ...membership(this.store,origin,channel), ...(entry ? { entry } : {}),
      ...(desktopLinkRoot ? { desktopLinkRoot } : {}),
      ...(a.goalMode === true ? { goalMode:true } : {}),
      ...(a.replyRoute ? { replyRoute:a.replyRoute } : {}),
      ...(dependencyAliases.length ?
        { dependencyKeys:[...new Set(dependencyAliases)].map(key => [key, this.store.ownedRequest(origin, key).id]) } : {}),
      ...(host && Array.isArray(a.roots) ? { originRoots:a.roots.filter(root => typeof root === 'string' && isAbsolute(root)) } : {}),
      ...(templated ? { template, acceptanceCriteria: a.acceptanceCriteria, initialDifficulty: difficulty } : {}),
      ...(notifyGroup ? { notifyGroup, initialNotifyGroup: notifyGroup } : {}),
      kind, mode, worktree, ...(worktree ? { repoRoot: worktreeRepo(cwd), worktreeTarget:worktreeDestination(cwd) } : {}),
      model, effort, difficulty, initialModel:model, initialEffort:effort,
      ...access, initialSandbox:access.sandbox, initialApprovalPolicy:access.approvalPolicy,
      timeouts, initialTimeouts: timeouts, modelUsage: {},
      status: 'queued', current: '等待执行', created: dispatched.toISOString(), updated: now(),
      sessionName: sessionTitle(title, dispatched, isDesktopReplyRoute(a.replyRoute) ? 'Codex桌面' : dispatcherLabel(a)),
      startedAt: null, finishedAt: null, turns: 0,
      lease: false, threadId: null, turnId: null, turnPending: false, turnIntent:'original',
      runKey: randomUUID(), prompt: goal, events: [], command: null, commands: [],
      result: null, savedOutcome: null, intent: null, delivery: null, noticeId: null };
    if (discussion) {
      Object.assign(t, { initialDelegate, initialDelegateOrigin, delegateOrigin: initialDelegateOrigin,
        awaitingDelegate: initialDelegate === 'subagent', reviewRequired: true });
      if (t.awaitingDelegate) this.store.log(t, 'delegate', '等待子代理认领');
      if (t.delegateOrigin) this.store.log(t, 'delegate', '已绑定直系子代理 ' + t.delegateOrigin);
    }
    this.store.persist(t, false, discussion ? { key: t.runKey + '/question', speaker:discussionHost(t), text:goal } : null);
    this.schedule();
    return this.controlResult(t);
  },
};
