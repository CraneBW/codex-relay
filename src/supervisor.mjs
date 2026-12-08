import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Codex, discussionInstructions, discussionSchema, instructions, outcome, resultSchema } from './codex.mjs';
import { astra, codingProfile, sessionPermission, sol, terra } from './models.mjs';
import { actionableNotice, active, clip, noticeRecipient, noticeReplyRoute, now, tail, taskLabel, terminal } from './store.mjs';
import { inside, realWorkspacePath } from './paths.mjs';
import { checkAdoption, checkContext, checkConversationAdoption, normalizeSourceTitle } from './context.mjs';
import { recordDiff, recordFileChanges } from './diffs.mjs';
import { conversationWorkspacePaths, requireDirectChild } from './lineage.mjs';
import { renderTemplate } from './templates.mjs';
import { runWorktreeJob } from './worktree-job.mjs';
import { assertMergeSource, createWorktree, legacyWorktreePlan, planWorktree, removeWorktree, worktreeCwd, worktreeDestination, worktreeRepo } from './worktrees.mjs';
import { executionHost, executionLocation, releaseTarget, remoteCwd, reserveTarget, sessionTitle, stopTarget } from './execution.mjs';
import { readReviewPrompt } from './review.mjs';
import { executionText } from './prompt-scope.mjs';
import { handoffDeadline } from './notices.mjs';
import { isDesktopReplyRoute, isDshReplyRoute } from './reply-route.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const dependencyHeader = '\n\n已验收的上游产出。以下内容供本任务引用。\n';
const maxDependencyContext = 12000;
const maxGoalObjective = 4000;
const nativeGoalMarker = runKey => '[codex-relay:' + runKey + ']\n';
const maxGoalText = maxGoalObjective - nativeGoalMarker('0'.repeat(36)).length;
const maxRecentCommands = 5;
const stoppedResult = (summary, evidence = '', next = '') => ({ outcome: 'blocked', summary: clip(summary), evidence: clip(evidence), next: clip(next) });
const worktreeBlocked = error => stoppedResult('任务 Worktree 不可用。', error.message, '请反重力核对并恢复原 Worktree 后续跑。');
const taskDraft = task => ({ ...task, events:[...(task.events ?? [])] });

function hasRunMarker(turn, marker) {
  const text = turn.items?.find(item => item.type === 'userMessage')?.content?.find(part => part.type === 'text')?.text;
  return text === marker || text?.startsWith(marker + '\n');
}

async function findOriginalTurn(rpc, task, marker) {
  let cursor;
  const seen = new Set();
  do {
    const page = await rpc.request('thread/turns/list', { threadId:task.threadId, limit:20,
      itemsView:'full', sortDirection:'desc', ...(cursor ? { cursor } : {}) });
    const turn = page.data.find(turn => turn.id === task.turnId || hasRunMarker(turn, marker));
    if (turn) return turn;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw Error('Codex 重复返回历史分页游标。');
    seen.add(cursor);
  } while (cursor && !task.intent);
}

// Older local workers only recorded turnPending after receiving a completion (false).
function needsReconciliation(task) {
  if (task.turnPending || task.resumePlan || task.targetStopPending && task.threadId) return true;
  return !task.turnIntent && !!task.threadId &&
    ['Codex 执行中断。', 'Codex 需要反重力处理。', '执行意外停止。'].includes(task.result?.summary);
}

function discussionReply(task, result) {
  if (task.kind === 'discussion' && result?.disagreement !== undefined)
    return { key:task.runKey + '/reply', speaker:'Astra Max', actor:'astra',
      text:[result.summary, result.evidence, result.disagreement, result.next].filter(Boolean).join('\n\n') };
  return null;
}
function canonicalPath(path) {
  try { return realWorkspacePath(path); } catch { return path; }
}

const dispatchedAt = task => task.created || task.updated || '';
const byDispatch = (a, b) => dispatchedAt(b).localeCompare(dispatchedAt(a)) || a.id.localeCompare(b.id);
const adoptionTask = task => ({ id:task.id, title:task.title, status:task.status, kind:task.kind || 'execution',
  host:task.host ?? null, cwd:task.cwd, executionCwd:task.executionCwd || task.cwd, threadId:task.threadId ?? null,
  noticeId:task.noticeId ?? null, dependsOn:task.dependsOn || [], current:clip(task.current, 300),
  updated:task.updated, created:task.created });
const maxTimerMs = 2147483647;
const timeoutKeys = ['idleTimeoutMs', 'commandTimeoutMs', 'timeoutMs'];
function timeoutOptions(args, previous = {}) {
  const options = { ...previous };
  for (const key of timeoutKeys) {
    const value = args[key];
    if (value === undefined) continue;
    const minimum = key === 'timeoutMs' ? 1 : 0;
    if (!Number.isSafeInteger(value) || value < minimum) throw Error(`${key} 必须是${minimum ? '正' : '非负'}整数毫秒。`);
    options[key] = value;
  }
  return options;
}
function envTimeout(name, fallback) {
  const ms = Number(process.env[name] || fallback);
  return Number.isInteger(ms) && ms >= 0 && ms <= maxTimerMs ? ms : fallback;
}
function watchdog(ms, expire) {
  if (!ms) return undefined;
  let timer, deadline;
  const arm = () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) expire();
    else timer = setTimeout(arm, Math.min(maxTimerMs, Math.ceil(remaining)));
  };
  const refresh = () => { clearTimeout(timer); deadline = performance.now() + ms; arm(); };
  refresh();
  return { refresh, clear: () => clearTimeout(timer) };
}
function clearWatchdogs(run) {
  run.idleTimer?.clear(); run.idleTimer = undefined;
  run.totalTimer?.clear(); run.totalTimer = undefined;
  for (const { timer } of run.activeCommands?.values() ?? []) timer?.clear();
  run.activeCommands?.clear();
}
function birth(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    if (process.platform === 'darwin') {
      const entry = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pgid=', '-o', 'lstart='], {
        encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC0' }, timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = /^(\d+)\s+(.+)$/.exec(entry.trim());
      return match && Number(match[1]) === pid ? 'darwin:' + match[2] : null;
    }
    return readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1).split(' ')[19];
  }
  catch { return null; }
}
function checkedCwd(value, roots) {
  if (!Array.isArray(roots) || !roots.length) throw Error('请在反重力项目中派单。当前对话没有挂载工作目录。');
  const path = value || (roots.length === 1 ? roots[0] : '');
  if (!isAbsolute(path)) throw Error('请指定当前项目中的绝对工作目录。');
  const cwd = realWorkspacePath(path);
  if (!statSync(cwd).isDirectory() || !roots.some(r => { try { return inside(realWorkspacePath(r), cwd); } catch { return false; } }))
    throw Error('派单目录必须位于当前反重力对话挂载的工作区。');
  return cwd;
}
function owner(a) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(a.origin || ''))
    throw Error('缺少反重力原对话 ID。请启用插件自带的 PreToolUse 钩子后重新派单。');
  if (!checkContext(a)) throw Error(isDesktopReplyRoute(a.replyRoute) ? '派单上下文未通过 Codex 桌面校验。' : '派单上下文未通过宿主校验。请通过反重力直接调用本插件的工具。');
  return a.origin;
}

function checkedNotifyGroup(value) {
  if (value == null) return null;
  const group = typeof value === 'string' ? value.trim() : '';
  if (!group || group.length > 140) throw Error('notifyGroup 必须是 1 至 140 个字符的组名，或使用 null 直接回传。');
  return group;
}

function taskPermission(a, mode, discussion, previous) {
  if (!discussion) return sessionPermission({ ...a, mode }, previous);
  if ((a.permission !== undefined && a.permission !== 'default') ||
      (a.sandbox !== undefined && a.sandbox !== 'read-only') ||
      (a.approvalPolicy !== undefined && a.approvalPolicy !== 'on-request'))
    throw Error('讨论任务权限固定为 default（read-only + on-request）。');
  return sessionPermission({ mode:'read' });
}

export class Supervisor {
  constructor(store) {
    this.store = store; this.runs = new Map(); this.closing = false;
    this.acceptances = new Map(); this.repoAcceptances = new Map();
    this.startRetries = new Map();
    this.targetReleases = new Map(); this.targetReleaseRetries = new Map(); this.targetWake = null;
    this.idleMs = envTimeout('CODEX_RELAY_TURN_IDLE_MS', 1800000);
    this.commandIdleMs = envTimeout('CODEX_RELAY_COMMAND_IDLE_MS', 600000);
  }

  async recover() {
    for (const t of this.store.tasks.values()) {
      if (t.recoveryWorktree) {
        this.retireRestoredAcceptance(t);
        if (t.status === 'review' || terminal.has(t.status)) continue;
      }
      if (!t.recoveryWorktree && t.targetReleasePending) void this.releaseTarget(t);
      if (!active.has(t.status)) {
        if (!t.recoveryWorktree && t.worktreeAcceptance?.releasePending) {
          try { await this.releaseAcceptanceTarget(t); }
          catch (error) { console.error('恢复工作树目标锁：', error.message); continue; }
        }
        if (t.worktreeAcceptance?.status === 'running' && t.status === 'review') {
          const retry = this.newAcceptanceAttempt(this.store.tasks.get(t.id), t.worktreeAcceptance.note);
          void this.queueAcceptance(retry).catch(error => console.error('恢复工作树验收：', error.message));
        } else if (t.mergeStatus === 'merged' && t.status === 'done') {
          await this.cleanupAcceptedWorktree(this.store.tasks.get(t.id));
        } else if (t.status === 'cancelled') this.cleanupFinishedWorktree(t);
        else if (t.worktreePath && ['review', 'host', 'waiting_user'].includes(t.status) && !existsSync(t.worktreePath)) {
          t.savedOutcome = worktreeBlocked(Error('任务 Worktree 已丢失。 ' + t.worktreePath));
          this.settle(t, true);
        }
        continue;
      }
      // A PID may have been reused while the worker was down.
      if (t.pid && t.birth && birth(t.pid) === t.birth) {
        try { process.kill(-t.pid, 'SIGTERM'); } catch {}
        await delay(200);
        if (birth(t.pid) === t.birth) { try { process.kill(-t.pid, 'SIGKILL'); } catch {} }
      }
      if (t.targetActive) await this.confirmStop(t);
      else if (t.host && t.mode === 'write' && (t.turnPending || t.turnId) && !t.targetEpoch) this.legacyStopPending(t);
      await this.captureDelivery(t);
      this.settle(t, true);
    }
    this.schedule();
  }

  resolveDependencies(keys, ownTasks, origin, id, requestKey) {
    const ids = new Set();
    for (const key of keys) {
      const upstream = this.store.tasks.get(key) || ownTasks.get(key);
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
  }

  async dispatch(a, discussion = false) {
    const dispatched = new Date();
    const origin = owner(a), host = executionHost(a.host);
    const cwd = host ? remoteCwd(host, a.cwd) : checkedCwd(a.cwd, a.roots);
    const templated = !discussion && a.template !== undefined;
    if (templated) a = renderTemplate(a);
    const template = templated ? a.template : null;
    const { model, effort, difficulty } = discussion ? { model:astra, effort:'max', difficulty:null }
      : codingProfile(a.difficulty, a.effort, undefined, a.model);
    const mode = discussion ? 'read' : a.mode || 'write';
    const kind = discussion ? 'discussion' : 'execution';
    const question = executionText(a.question), position = executionText(a.position), materials = executionText(a.materials);
    const goal = discussion ? [question, '反重力的初步判断或疑点', position,
      ...(materials ? ['可核对的材料', materials] : [])].join('\n') : executionText(a.goal);
    if (discussion && (!question?.trim() || !position?.trim())) throw Error('讨论需要明确的问题和反重力自己的判断或疑点。');
    if (!a.title?.trim() || !goal?.trim() || !a.requestKey?.trim())
      throw Error('派单需要标题、任务和唯一 requestKey。');
    if (a.goalMode && discussion) throw Error('原生 /goal 仅用于 Codex 执行派单。');
    if (a.goalMode && goal.length > maxGoalText) throw Error('原生 /goal 正文最多 ' + maxGoalText + ' 字符，请精简目标。');
    const title = clip(a.title, 160);
    if (!['write', 'read'].includes(mode)) throw Error('无效的工作区模式。');
    if (a.worktree !== undefined && typeof a.worktree !== 'boolean') throw Error('worktree 必须是布尔值。');
    const worktree = a.worktree === true;
    if (worktree && (discussion || mode !== 'write')) throw Error('worktree: true 仅用于 relay_dispatch 的 write 任务。');
    if (worktree && host) throw Error('SSH 派单使用目标机的指定目录。请省略 worktree。');
    const access = taskPermission(a, mode, discussion);
    const timeouts = timeoutOptions(a);
    const notifyGroup = checkedNotifyGroup(a.notifyGroup);
    const initialDelegate = discussion ? a.delegate ?? null : null;
    const initialDelegateOrigin = discussion ? a.delegateOrigin ?? null : null;
    if (initialDelegate && initialDelegateOrigin) throw Error('delegate 与 delegateOrigin 只能传一个。');
    const requestMaps = () => {
      const owned = new Map(), dispatched = new Map();
      for (const task of this.store.tasks.values()) {
        if (task.origin === origin) owned.set(task.requestKey, task);
        if ((task.originalOrigin ?? task.origin) !== origin) continue;
        const key = task.originalRequestKey ?? task.requestKey;
        // Older databases can already contain duplicate dispatches. Preserve the earliest receipt.
        if (!dispatched.has(key)) dispatched.set(key, task);
      }
      return { owned, dispatched };
    };
    let requests = requestMaps();
    if (initialDelegateOrigin && !requests.owned.has(a.requestKey) && !requests.dispatched.has(a.requestKey)) {
      await requireDirectChild(origin, initialDelegateOrigin);
      if (this.closing) throw Error('反重力正在关闭，进度已保存。');
      requests = requestMaps();
    }
    const known = requests.dispatched.get(a.requestKey) ?? requests.owned.get(a.requestKey);
    const id = known?.id || randomUUID();
    const transferred = !!known && known.origin !== origin;
    const graphId = a.graphId ?? null, graphTitle = a.graphTitle ?? null, nodeLabel = a.nodeLabel ?? null;
    const parentIds = new Set(known?.dependsOn ?? []);
    const dependencyKeys = a.dependsOn || [];
    const recordedKeys = new Map(known?.dependencyKeys ?? []);
    // A previously admitted parent can move independently. A retry still refers to the
    // same initial edges, including request-key aliases used in the dispatching chat.
    const retryParents = known && [...new Set(dependencyKeys.map(key => parentIds.has(key) ? key :
      recordedKeys.get(key) ?? requests.dispatched.get(key)?.id ?? requests.owned.get(key)?.id))];
    const originalEdges = retryParents && retryParents.length === parentIds.size && retryParents.every(id => parentIds.has(id));
    if (transferred && !originalEdges) throw Error('这个 requestKey 的前置依赖不同。变更任务参数需要新的 requestKey。');
    const dependsOn = originalEdges ? retryParents : this.resolveDependencies(dependencyKeys, requests.owned, origin, id, a.requestKey);
    if (known) {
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
      const dispatchCwd = known.recoveryWorktree?.originalCwd ?? known.cwd;
      if ((known.kind ?? 'execution') !== kind || (known.template ?? null) !== template ||
          !!known.goalMode !== (a.goalMode === true) ||
          (templated && (known.title !== title || known.initialDifficulty !== difficulty)) ||
          (known.host ?? null) !== host || dispatchCwd !== cwd || known.goal !== goal || known.mode !== mode || (known.initialModel ?? known.model) !== model ||
          (known.initialEffort ?? known.effort) !== effort || (known.graphId ?? null) !== graphId ||
          (known.graphTitle ?? null) !== graphTitle || (known.nodeLabel ?? null) !== nodeLabel ||
          originalParents.length !== dependsOn.length || dependsOn.some(parent => !originalParents.includes(parent)))
        throw Error('这个 requestKey 已用于另一个任务。变更任务参数需要新的 requestKey。');
      return transferred ? { id, requestKey:a.requestKey, transferred:true } : this.store.view(known);
    }
    const dependencyAliases = dependencyKeys.filter(key => !this.store.tasks.has(key));
    const t = { id, origin, host, cwd, title, goal, requestKey: a.requestKey, graphId, graphTitle, nodeLabel, dependsOn,
      ...(a.goalMode === true ? { goalMode:true } : {}),
      ...(a.replyRoute ? { replyRoute:a.replyRoute } : {}),
      ...(dependencyAliases.length ? { dependencyKeys:[...new Set(dependencyAliases)].map(key => [key, requests.owned.get(key).id]) } : {}),
      ...(host && Array.isArray(a.roots) ? { originRoots:a.roots.filter(root => typeof root === 'string' && isAbsolute(root)) } : {}),
      ...(templated ? { template, acceptanceCriteria: a.acceptanceCriteria, initialDifficulty: difficulty } : {}),
      ...(notifyGroup ? { notifyGroup, initialNotifyGroup: notifyGroup } : {}),
      kind, mode, worktree, ...(worktree ? { repoRoot: worktreeRepo(cwd), worktreeTarget:worktreeDestination(cwd) } : {}),
      model, effort, difficulty, initialModel:model, initialEffort:effort,
      ...access, initialSandbox:access.sandbox, initialApprovalPolicy:access.approvalPolicy,
      timeouts, initialTimeouts: timeouts, modelUsage: {},
      status: 'queued', current: '等待执行', created: dispatched.toISOString(), updated: now(),
      sessionName: sessionTitle(title, dispatched, isDshReplyRoute(a.replyRoute) ? 'DSH' : isDesktopReplyRoute(a.replyRoute) ? 'Codex桌面' : undefined),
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
    this.store.persist(t, false, discussion ? { key: t.runKey + '/question', speaker: '反重力', text: goal } : null);
    this.schedule();
    return this.controlResult(t);
  }

  controlResult(task, detail = false) {
    const view = this.store.view(task, detail);
    const retry = this.startRetries.get(task.id);
    if (task.status === 'queued' && retry) view.schedulingError = retry.message;
    return view;
  }

  inspect(a) {
    const caller = owner(a);
    if (a.waitForUser !== undefined && (!a.review || !a.expectedNotice || !a.id || typeof a.waitForUser !== 'boolean'))
      throw Error('设置人工验收等待时须提供任务 ID、review: true 和当前 expectedNotice。');
    const visible = t => t && (t.origin === caller || t.delegateOrigin === caller);
    if (a.id) {
      const t = this.store.tasks.get(a.id);
      if (!visible(t)) throw Error(isDshReplyRoute(a.replyRoute)
        ? '当前 DSH 对话没有这项派单。要接手旧对话的任务，请明确要求查看之前派出的任务。'
        : '当前反重力对话没有这项派单。');
      if (a.expectedNotice && a.expectedNotice !== t.noticeId) throw Error('这条通知已过期，请检查任务的最新状态。');
      if (a.review) {
        const discussion = t.kind === 'discussion';
        if (caller !== t.origin || t.status !== 'review' || t.delegateOrigin || t.awaitingDelegate)
          throw Error(discussion ? '讨论完成并交回控制权后，由发起派单的主对话开始审核。' : '任务交付后，由当前负责的对话开始验收。');
        if (!discussion && (!t.noticeId || a.expectedNotice !== t.noticeId))
          throw Error('开始验收时请提供这笔任务的当前事件 ID。');
        const reviewPrompt = discussion ? readReviewPrompt() : null;
        const fields = discussion ? { reviewedRunKey:t.runKey } : { reviewedNoticeId:t.noticeId };
        const reviewed = this.beginHandoff(t, caller, a, fields);
        const result = this.store.view(reviewed, true, a);
        return discussion ? { ...result, reviewPrompt } : result;
      }
      if (a.acknowledge) {
        if (!actionableNotice(t) || !a.expectedNotice) throw Error('开始处理时请提供这笔任务的当前事件 ID。');
        if (noticeRecipient(t) !== caller) throw Error('这条通知应由当前负责的对话处理。');
        if (t.status === 'review' && !t.delegateOrigin) throw Error('主对话请使用 review: true 开始审核或验收。');
        return this.store.view(this.beginHandoff(t, caller, a), true, a);
      }
      return this.store.view(t, true, a);
    }
    if (a.review || a.acknowledge) throw Error('开始处理需要指定单个任务 ID。');
    const all = [...this.store.tasks.values()].filter(visible)
      .sort((a,b) => Number(terminal.has(a.status)) - Number(terminal.has(b.status)) || b.updated.localeCompare(a.updated));
    const offset = a.offset || 0;
    return { total:all.length, offset, tasks:all.slice(offset,offset+40).map(t => this.store.view(t)) };
  }

  beginHandoff(task, caller, { waitForUser, replyRoute, expectedNotice }, fields = {}) {
    const recordedRoute = noticeReplyRoute(task);
    // Only the authenticated recipient handling the current event can repair a queued route.
    const routeChanged = replyRoute && replyRoute !== recordedRoute && (!recordedRoute ||
      expectedNotice && expectedNotice === task.noticeId && task.delivery === 'retry' && recordedRoute[0] === replyRoute[0]);
    if (routeChanged)
      fields = { ...fields, [task.delegateOrigin ? 'delegateReplyRoute' : 'replyRoute']:replyRoute };
    const next = { ...task, ...fields };
    let state = null;
    if (actionableNotice(task)) {
      const waiting = waitForUser ?? task.handoffState === 'waiting_user';
      if (waiting && task.handoffState === 'waiting_user' && task.handoffSession === caller &&
          task.handoffNoticeId === task.noticeId && Object.entries(fields).every(([key, value]) => task[key] === value)) return task;
      const progress = Date.now();
      const deadline = handoffDeadline(progress);
      const handoffState = waiting ? 'waiting_user' : 'started';
      Object.assign(next, { handoffState, handoffSession:caller, handoffNoticeId:task.noticeId,
        handoffStartedAt:task.handoffStartedAt || new Date(progress).toISOString(),
        handoffProgressAt:new Date(progress).toISOString(), handoffDeadlineAt:waiting ? null : new Date(deadline).toISOString(),
        handoffReminderAt:null, handoffQuotaUntil:null, handoffError:'' });
      if (task.handoffState !== handoffState) {
        next.handoffReminders = 0;
        next.events = [...task.events];
        const event = !task.handoffStartedAt ? 'handoff_started' : waiting ? 'handoff_wait' : 'handoff_resumed';
        this.store.log(next, event, waiting ? '按用户要求等待人工验收。' : '负责的对话已开始处理本轮结果。');
      }
      // An early manual review still allows the pending first delivery to finish.
      if (waiting || task.handoffState === 'waiting_user' || task.delivery === 'sent' || task.delivery === 'failed')
        state = { retryAt:!waiting && ['sent', 'failed'].includes(task.delivery) ? deadline : 0 };
      else if (routeChanged) state = { retryAt:0 };
    }
    return this.store.persist(next, false, null, state);
  }

  adopt(a) {
    const caller = owner(a);
    const conversation = a.scope === 'conversation';
    if (conversation && (a.id !== undefined || a.fromOrigin !== undefined || a.includeRemote !== undefined))
      throw Error('按原会话接管时，请使用标题选择，或让 Relay 查找候选。');
    if (!conversation && (a.scope !== undefined || a.sourceTitle !== undefined || (!a.id && a.fromOrigin)))
      throw Error('跨对话接管须指定单笔任务 ID。');
    if (conversation && !checkConversationAdoption(a)) throw Error('整批接管须由用户明确授权。');
    if (a.id && !checkAdoption(a)) throw Error('跨对话接管须由用户明确授权此任务。');
    if (!Array.isArray(a.roots) || !a.roots.length) throw Error('请在反重力项目中接管任务。当前对话没有挂载工作目录。');
    const callerRoots = a.roots.map(canonicalPath);
    const mounted = new Map();
    const inMountedWorkspace = path => {
      if (!mounted.has(path)) {
        const resolved = canonicalPath(path);
        mounted.set(path, callerRoots.some(root => inside(root, resolved)));
      }
      return mounted.get(path);
    };
    const inWorkspace = task => {
      if (task.host) return false;
      const path = task.recoveryWorktree?.originalRepoRoot || task.repoRoot || task.cwd;
      return !!path && inMountedWorkspace(path);
    };
    if (conversation) {
      const workspace = JSON.stringify([...new Set(callerRoots)].sort());
      return this.adoptConversation(caller, normalizeSourceTitle(a.sourceTitle), workspace, inWorkspace, inMountedWorkspace, a.replyRoute);
    }
    if (!a.id) {
      const sessions = [];
      for (const [origin, originTasks] of this.adoptionSources(caller)) {
        const allowRemote = a.includeRemote !== false &&
          (a.includeRemote === true || originTasks.some(inWorkspace) || originTasks.every(t => !!t.host));
        const visible = originTasks.filter(t => (t.host ? allowRemote : inWorkspace(t)));
        if (!visible.length) continue;
        const counts = { running: 0, queued: 0, review: 0, blocked: 0, waiting_user: 0, host: 0, done: 0, cancelled: 0 };
        const pendingTasks = [];
        let latestUpdated = '', latestTitle = '';
        for (const task of visible) {
          if (active.has(task.status)) counts.running++;
          else if (counts[task.status] !== undefined) counts[task.status]++;
          if (task.updated > latestUpdated) {
            latestUpdated = task.updated;
            latestTitle = task.title;
          }
          if (!terminal.has(task.status)) {
            pendingTasks.push({
              id: task.id, title: task.title, status: task.status, kind: task.kind || 'execution',
              cwd: task.cwd, host: task.host ?? null, updated: task.updated, noticeId: task.noticeId ?? null,
            });
          }
        }
        pendingTasks.sort((x, y) => y.updated.localeCompare(x.updated));
        sessions.push({
          origin, total: visible.length, counts, latestUpdated, latestTitle,
          pendingTasks: pendingTasks.slice(0, 12),
        });
      }
      sessions.sort((x, y) => y.latestUpdated.localeCompare(x.latestUpdated));
      return { caller, sessions: sessions.slice(0, 20) };
    }

    const task = this.store.tasks.get(a.id);
    if (!task) throw Error('找不到指定的任务：' + a.id);
    const fromOrigin = task.origin;
    if (a.fromOrigin && a.fromOrigin !== fromOrigin)
      throw Error('指定任务不属于该原对话：' + a.fromOrigin);
    if (fromOrigin === caller) return { adoptedCount: 0, fromOrigin, tasks: [] };
    if (task.host ? a.includeRemote === false : !inWorkspace(task))
      throw Error('被接管任务的工作目录必须位于当前反重力对话挂载的工作区，或明确接管该远端任务。');
    this.store.adoptTasks([task], caller, null, a.replyRoute);
    this.schedule();
    return {
      adoptedCount: 1,
      fromOrigin,
      tasks: [{ ...this.store.view(task), ...(task.noticeId ? { noticeId: task.noticeId } : {}) }],
    };
  }

  adoptionSources(caller) {
    const sources = new Map();
    for (const task of this.store.tasks.values()) {
      if (task.origin === caller) continue;
      if (!sources.has(task.origin)) sources.set(task.origin, []);
      sources.get(task.origin).push(task);
    }
    return sources;
  }

  conversationAdoptionResult(caller, binding, adoptedCount, visible) {
    const tasks = binding.taskIds.map(id => this.store.tasks.get(id)).filter(task => task?.origin === caller && visible(task, binding));
    const history = binding.historyIds.map(id => this.store.tasks.get(id)).filter(task => task &&
      task.origin === (binding.historyOwners?.[task.id] ?? binding.source) && terminal.has(task.status) && visible(task, binding));
    return { adoptedCount, fromOrigin:binding.source, sourceTitle:binding.title, tasks:tasks.map(adoptionTask),
      history:history.map(adoptionTask), historyCount:history.length };
  }

  async adoptConversation(caller, selectedTitle, workspace, inWorkspace, inMountedWorkspace, replyRoute) {
    const visible = (task, binding) => {
      if (!task.host) return inWorkspace(task);
      if (task.originRoots?.length) return task.originRoots.some(inMountedWorkspace);
      if (binding.workspace) return binding.workspace === workspace;
      return binding.taskIds.concat(binding.historyIds).some(id => {
        const member = this.store.tasks.get(id);
        return member && inWorkspace(member);
      });
    };
    const existing = () => {
      const binding = this.store.conversationAdoption(caller);
      if (!binding) return null;
      if (selectedTitle && selectedTitle !== binding.title) throw Error('本对话已接管另一条原会话。');
      return this.conversationAdoptionResult(caller, binding, 0, visible);
    };
    const repeated = existing();
    if (repeated) return repeated;
    const initialSources = this.adoptionSources(caller);
    // Older SSH tasks lack their dispatch workspace. Ask the host about their original chats.
    const legacy = isDshReplyRoute(replyRoute) ? [] : [...initialSources].filter(([, tasks]) =>
      !tasks.some(inWorkspace) && tasks.some(task => task.host && !task.originRoots?.length));
    const legacyRoots = new Map(await Promise.all(legacy.slice(0, 12).map(async ([origin]) =>
      [origin, await conversationWorkspacePaths(origin)])));
    if (this.closing) throw Error('反重力正在关闭，进度已保存。');
    const takenWhileReading = existing();
    if (takenWhileReading) return takenWhileReading;
    const sources = [];
    const movedDuringLookup = [...initialSources].some(([origin, tasks]) =>
      tasks.some(task => this.store.tasks.get(task.id)?.origin !== origin));
    // The data directory has one writer. From here through the commit there is no await.
    // Include dispatches that completed while the host was resolving older SSH workspaces.
    for (const [origin, tasks] of this.adoptionSources(caller)) {
      const localMatch = tasks.some(inWorkspace);
      const roots = legacyRoots.get(origin) ?? [];
      const access = task => {
        if (!task.host) return inWorkspace(task) ? 'eligible' : 'outside';
        if (task.originRoots?.length) return task.originRoots.some(inMountedWorkspace) ? 'eligible' : 'outside';
        if (localMatch || roots.some(inMountedWorkspace)) return 'eligible';
        return roots.length ? 'outside' : 'unknown';
      };
      const visible = tasks.filter(task => access(task) !== 'outside').sort(byDispatch);
      if (!visible.length) continue;
      const pending = visible.filter(task => !terminal.has(task.status));
      const latest = visible[0];
      const outsideCount = tasks.filter(task => !terminal.has(task.status) && access(task) === 'outside').length;
      sources.push({ origin, latestTitle:normalizeSourceTitle(latest.title) || '未命名任务', lastDispatchedAt:dispatchedAt(latest),
        pending, history:visible.filter(task => terminal.has(task.status)), outsideCount,
        requiresSelection:!visible.some(task => access(task) === 'eligible') || pending.some(task => access(task) === 'unknown') });
    }
    sources.sort((a, b) => b.lastDispatchedAt.localeCompare(a.lastDispatchedAt) || a.origin.localeCompare(b.origin));
    const labels = new Map();
    for (const source of sources) labels.set(source.latestTitle, (labels.get(source.latestTitle) ?? 0) + 1);
    const usedLabels = new Set();
    for (const source of sources) {
      const label = labels.get(source.latestTitle) === 1 ? source.latestTitle
        : source.latestTitle + '（' + source.lastDispatchedAt + '）';
      source.sourceTitle = label;
      let index = 2;
      while (usedLabels.has(source.sourceTitle)) source.sourceTitle = label + '（候选 ' + index++ + '）';
      usedLabels.add(source.sourceTitle);
    }
    const pendingSources = sources.filter(source => source.pending.length > 0);
    const candidates = pendingSources.length ? pendingSources : sources;
    const offered = selectedTitle && this.store.offeredSource(caller, workspace, selectedTitle);
    const chosen = selectedTitle ? sources.find(source => source.origin === offered) :
      !movedDuringLookup && candidates.length === 1 && !candidates[0].requiresSelection ? candidates[0] : null;
    if (!chosen) return { adoptedCount:0, tasks:[], history:[], historyCount:0,
      candidates:candidates.map(source => ({
        origin:source.origin, sourceTitle:this.store.offerAdoption(caller, workspace, source), latestTitle:source.latestTitle,
        lastDispatchedAt:source.lastDispatchedAt, pendingCount:source.pending.length, outsideCount:source.outsideCount,
        taskTitles:source.pending.slice(0, 3).map(task => task.title),
      })) };
    if (chosen.outsideCount) throw Error('原会话有未结束的任务在当前工作区之外。请挂载涉及的原工作区后重试。');
    const history = new Map(chosen.history.map(task => [task.id, task.origin]));
    // Older bindings stored only direct history. Walk the chain and validate the actual
    // owner of every terminal task rather than exposing all tasks from an ancestor.
    const visited = new Set();
    for (let source = chosen.origin; !visited.has(source);) {
      visited.add(source);
      const previous = this.store.conversationAdoption(source);
      if (!previous) break;
      for (const id of previous.historyIds) {
        const task = this.store.tasks.get(id);
        if (task && terminal.has(task.status) && task.origin === (previous.historyOwners[id] ?? previous.source) &&
            visible(task, previous)) history.set(id, task.origin);
      }
      if (previous.workspace) break; // Newer bindings contain the complete authorized snapshot.
      source = previous.source;
    }
    const binding = { source:chosen.origin, title:selectedTitle || chosen.sourceTitle, workspace,
      taskIds:chosen.pending.map(task => task.id), historyIds:[...history.keys()], historyOwners:Object.fromEntries(history) };
    this.store.adoptTasks(chosen.pending, caller, binding, replyRoute);
    if (chosen.pending.length) this.schedule();
    return this.conversationAdoptionResult(caller, binding, chosen.pending.length, visible);
  }

  wakeTargetQueue() {
    if (this.closing || this.targetWake) return;
    this.targetWake = setTimeout(() => {
      this.targetWake = null;
      for (const task of this.store.tasks.values()) if (task.targetReleasePending) void this.releaseTarget(task);
      this.schedule();
    }, 1500);
    this.targetWake.unref();
  }

  async releaseTarget(t) {
    if (this.targetReleases.has(t.id)) return this.targetReleases.get(t.id);
    const epoch = t.targetEpoch;
    const retry = this.targetReleaseRetries.get(t.id);
    if (retry?.epoch === epoch && retry.after > Date.now()) { this.wakeTargetQueue(); return; }
    const release = (async () => {
      let released = false;
      try {
        await stopTarget(t, 'release');
        this.targetReleaseRetries.delete(t.id);
        const latest = this.store.tasks.get(t.id);
        if (latest?.targetEpoch === epoch && latest.targetReleasePending) {
          const cleared = { ...latest };
          delete cleared.targetReleasePending;
          this.store.persist(cleared);
          released = true;
        }
      } catch {
        const interval = Math.min(300000, (retry?.epoch === epoch ? retry.interval * 2 : 5000));
        this.targetReleaseRetries.set(t.id, {epoch,interval,after:Date.now() + interval});
        this.wakeTargetQueue();
      } finally {
        this.targetReleases.delete(t.id);
        const latest = this.store.tasks.get(t.id);
        if (latest?.targetReleasePending && latest.targetEpoch !== epoch) this.wakeTargetQueue();
      }
      if (released) this.schedule();
    })();
    this.targetReleases.set(t.id, release);
    return release;
  }

  legacyStopPending(t) {
    t.targetStopPending = true; t.lease = true; t.intent = null;
    t.savedOutcome = stoppedResult('旧版远端写任务需要核实停写。', '这轮执行早于目标写租约协议。', '目标机恢复连接后，再次接手或续跑以核对原轮次。');
  }

  async confirmLegacyStop(t) {
    if (!t.threadId) throw Error('缺少旧版远端执行的线程记录，无法核实停写。');
    const rpc = new Codex(t.executionCwd || t.cwd, () => {}, () => {}, null, t.host);
    try {
      await rpc.init();
      const { thread } = await rpc.request('thread/read', { threadId:t.threadId, includeTurns:true });
      const turn = thread.turns?.find(turn => t.turnId ? turn.id === t.turnId : turn.items?.some(item =>
        item.type === 'userMessage' && item.content?.some(part => part.text?.includes('[codex-relay:' + t.runKey + ']'))));
      if (!turn || !['completed','failed','interrupted'].includes(turn.status))
        throw Error('目标机尚未返回原写轮次的终止记录。');
    } finally { await rpc.close(); }
  }

  async confirmStop(t) {
    try {
      if (t.targetEpoch) await stopTarget(t);
      else await this.confirmLegacyStop(t);
      t.targetActive = false; delete t.targetStopPending;
      return true;
    } catch (error) {
      t.targetStopPending = true; t.lease = true; t.intent = null;
      t.savedOutcome = stoppedResult('目标机停写待确认，仍保留目录写锁。', error.message, '恢复目标机连接后，再次接手、取消或续跑原任务。');
      return false;
    }
  }

  schedule() {
    if (this.closing || this.runs.size >= this.store.maxConcurrent) return;
    const owners = this.store.writeOwners();
    for (const t of this.store.tasks.values()) {
      if (this.runs.size >= this.store.maxConcurrent) break;
      if (t.status !== 'queued' || t.awaitingDelegate || this.runs.has(t.id) || this.startRetries.get(t.id)?.timer) continue;
      if (!t.host && !t.worktree && t.mode === 'write' && [...this.repoAcceptances.keys()].some(
        root => inside(root, t.cwd) || inside(t.cwd, root))) continue;
      if (t.targetRetryAt > Date.now()) { this.wakeTargetQueue(); continue; }
      if (this.store.pendingUpstreams(t).length || this.store.writeBlockers(t, owners).length) continue;
      const started = now();
      try {
        this.store.persist({ ...t, lease:true, status:'starting',
          current:t.recovering ? '核对退出前的执行记录' : '正在连接 Codex',
          runStartedAt:started, startedAt:t.startedAt ?? started, finishedAt:null, durationMs:t.durationMs ?? 0 });
      } catch (error) {
        if (!Number.isInteger(error.errcode)) throw error;
        // Dispatch/resume already committed the queue entry. Retry admission from
        // that entry without issuing another control transition or starting a CLI.
        const delay = Math.min(60000, 2 * (this.startRetries.get(t.id)?.delay ?? 500));
        const retry = { delay, message:error.message };
        console.error('[codex-relay] 排队任务启动写入失败，将重试', t.id, error.message);
        retry.timer = setTimeout(() => {
          retry.timer = null;
          if (this.store.tasks.get(t.id)?.status !== 'queued') this.startRetries.delete(t.id);
          this.schedule();
        }, delay).unref();
        this.startRetries.set(t.id, retry);
        if ((error.errcode & 0xff) === 19) continue; // A row constraint can leave other tasks runnable.
        break;
      }
      this.startRetries.delete(t.id);
      if (t.mode === 'write' && !t.worktree && !owners.includes(t)) owners.push(t);
      void this.execute(t);
    }
  }

  dependencyContext(t) {
    if (!t.dependsOn?.length) return '';
    const sources = t.dependsOn.map(id => {
      const upstream = this.store.tasks.get(id);
      const source = { 节点: clip(executionText(taskLabel(upstream)), 160), 结论: clip(executionText(upstream.result?.summary), 1200),
        证据: clip(executionText(upstream.result?.evidence), 1600), 验收结论: clip(executionText(upstream.current), 1000) };
      if (upstream.host) source.执行位置 = executionLocation(upstream);
      if (upstream.kind === 'discussion') {
        source.分歧与限制 = clip(executionText(upstream.result?.disagreement), 1000);
        source.子代理交接纪要 = clip(executionText(upstream.handoff?.note), 1000);
      }
      return Object.fromEntries(Object.entries(source).filter(([, value]) => value));
    });
    const budget = maxDependencyContext - dependencyHeader.length;
    let payload = JSON.stringify(sources);
    // Shorten all sources together so a long first result cannot crowd out later dependencies.
    for (let fieldLimit = 1600; payload.length > budget;) {
      fieldLimit = Math.floor(fieldLimit * budget / payload.length);
      payload = JSON.stringify(sources.map(source => Object.fromEntries(
        Object.entries(source).map(([key, value]) => [key, clip(value, fieldLimit)]))));
    }
    return dependencyHeader + payload;
  }

  async execute(t) {
    let end;
    const ended = new Promise(resolve => { end = resolve; });
    let closed;
    const run = { end, ended, closed: new Promise(resolve => { closed = resolve; }), final: '', rpc: null,
      commandIds: new Set(), activeCommands: new Map(), fileChangeIds: new Set() };
    // A completion can arrive during thread/resume or a paginated history read.
    if (t.recovering) run.completions = new Map();
    this.runs.set(t.id, run);
    try {
      let cwd = t.host ? t.executionCwd || t.cwd : t.cwd;
      if (t.worktree) {
        try {
          if (!t.worktreePath) {
            planWorktree(t, this.store.worktreesDir);
            this.store.persist(t);
          }
          if (t.worktreePhase === 'planned' || legacyWorktreePlan(t)) {
            createWorktree(t);
            this.store.persist(t);
          }
          cwd = worktreeCwd(t);
          if (t.worktreePhase !== 'used') {
            t.worktreePhase = 'used';
            this.store.persist(t);
          }
        } catch (error) {
          t.savedOutcome = worktreeBlocked(error); return;
        }
      }
      const sharedWrite = t.mode === 'write' && !t.worktree;
      if (sharedWrite) {
        if ((t.targetActive || t.targetStopPending || t.host && !t.targetEpoch && t.turnPending) && !await this.confirmStop(t)) return;
        t.targetEpoch = (t.targetEpoch || 0) + 1; t.targetAttempt = randomUUID();
        t.targetActive = true;
        delete t.targetReleasePending; delete t.targetRetryAt; delete t.targetBlocker;
        this.store.persist(t); // fence a delayed SSH launch, even if the worker dies before spawn()
      }
      const rpc = new Codex(cwd, packet => this.message(t, run, packet), reason => end({ error: reason }),
        () => { if (!t.intent && !run.fallbackStop) run.idleTimer?.refresh(); }, t.host, sharedWrite ? t : null);
      run.rpc = rpc;
      t.pid = rpc.child.pid || null; t.birth = t.pid ? birth(t.pid) : null;
      this.store.persist(t);
      await rpc.init();
      if (sharedWrite && !t.targetId) { t.targetId = rpc.targetId; this.store.persist(t); }
      if (t.intent || run.fallbackStop) return;
      if (t.host) cwd = t.executionCwd = rpc.cwd;
      const discussion = t.kind === 'discussion';
      const model = t.model = discussion ? astra : t.model || sol;
      if (discussion || (model !== terra && t.effort === 'ultra')) t.effort = 'max';
      const { permission, sandbox, approvalPolicy } = taskPermission({}, t.mode, discussion, t);
      const opts = { cwd, model, approvalPolicy, sandbox,
        config: { model_reasoning_effort: t.effort,
          // A dotted override preserves the target's writable roots and temporary-directory policy.
          ...(sandbox === 'workspace-write' ? { 'sandbox_workspace_write.network_access': true } : {}) },
        developerInstructions: discussion ? discussionInstructions : instructions };
      if (t.goalMode && sandbox === 'read-only') {
        delete opts.sandbox;
        opts.permissions = 'relay-goal-read';
        Object.assign(opts.config, {
          'permissions.relay-goal-read.extends': ':read-only',
          'permissions.relay-goal-read.network.enabled': true,
        });
      }
      if (t.goalMode) {
        opts.developerInstructions += '\nFor native /goal, use its own lifecycle. When complete, summarize the result, checks and absolute deliverable paths in Chinese.';
        run.goalEvents = [];
      }
      // A crash can persist the thread before the initial turn is sent.
      const initialPrompt = !t.threadId || (t.recovering && (t.prompt === t.goal || t.runKey === t.initialRunKey));
      const method = t.threadId ? 'thread/resume' : 'thread/start';
      run.resuming = !!t.threadId;
      run.startingThread = !t.threadId;
      const data = await rpc.request(method, t.threadId ? { ...opts, threadId: t.threadId, excludeTurns: true } : { ...opts, ephemeral: false });
      run.startingThread = false;
      if (t.threadId && t.threadId !== data.thread.id) throw Error('Codex 返回了不同的会话。原任务已保留。');
      t.threadId = data.thread.id;
      if (t.recoveryWorktree && canonicalPath(data.thread.cwd) !== cwd)
        throw Error('Codex 返回的会话目录与恢复副本不符。预期 ' + cwd + '，实际 ' + (data.thread.cwd || '未知'));
      t.executionCwd = data.thread.cwd || cwd;
      this.store.log(t, 'permission', `${permission} · ${sandbox} · ${approvalPolicy}`);
      this.store.persist(t);
      if (t.intent || run.fallbackStop) return;
      if (t.sessionName && !t.namedSession) {
        await rpc.request('thread/name/set', { threadId: t.threadId, name: t.sessionName });
        t.namedSession = true;
        this.store.persist(t);
      }
      if (t.intent || run.fallbackStop) return;
      if (t.goalMode) {
        await this.executeGoal(t, run, ended, initialPrompt);
        return;
      }
      const marker = '[codex-relay:' + t.runKey + ']';
      let live;
      if (t.recovering) {
        // A legacy SSH retryNote supplemented recovery. It never identified a new turn.
        if (t.retryNote && !t.resumePlan) t.resumePlan = { kind:'recover' };
        delete t.retryNote;
        let prior = await findOriginalTurn(rpc, t, marker);
        if (t.intent || run.fallbackStop) return;
        prior = run.completions.get(prior?.id ?? t.turnId) ?? prior ??
          [...run.completions.values()].find(turn => hasRunMarker(turn, marker));
        delete run.completions;
        if (prior) this.recordTurn(t, run, prior.id);
        const interrupted = ['interrupted', 'failed'].includes(prior?.status) && (t.resumePlan || t.turnIntent === 'followup');
        // A replacement app-server can be idle with the disconnected turn still recorded as inProgress.
        const idleFollowup = t.resumePlan?.kind === 'followup' && prior?.status === 'inProgress' && data.thread.status?.type === 'idle';
        if (prior?.status === 'completed' || interrupted || idleFollowup) {
          const text = prior.items?.filter(i => i.type === 'agentMessage').at(-1)?.text ?? run.final;
          t.savedOutcome = prior.status === 'completed' ? outcome(text) || stoppedResult('已找到结束的执行轮次，需要反重力核对结果。', text)
            : stoppedResult('Codex 轮次' + (prior.status === 'failed' ? '失败' : '中断'), prior.error?.message || text);
          t.turnPending = false; t.recovering = false;
          this.store.persist(t); return;
        }
        if (prior?.status === 'inProgress' && data.thread.status?.type === 'active') {
          live = prior;
        } else if (t.resumePlan || (t.turnPending && t.turnIntent === 'followup') || (!prior && (t.turnPending || t.turnId))) {
          // An uncertain submission may have produced effects even if history is incomplete.
          t.turnPending = true;
          throw Error('原会话中尚未确认本轮结束。请核对原轮次后用 recover 重连。');
        }
      }
      if (t.intent || run.fallbackStop) return;
      run.watchingTurn = true;
      this.watchTurn(t, run);
      if (!live) {
        const recovery = t.recovering ? '\n上轮中断。请先核对现场再继续。' : '';
        const context = initialPrompt ? this.dependencyContext(t) : '';
        this.store.log(t, 'model', model + ' · ' + t.effort);
        // Workspace-write uses the thread configuration. Read-only enables networking on the turn.
        const sandboxOverride = sandbox === 'read-only' ? { sandboxPolicy:{ type:'readOnly', networkAccess:true } }
          : sandbox === 'danger-full-access' ? { sandboxPolicy:{ type:'dangerFullAccess' } } : {};
        t.turnPending = true;
        this.store.persist(t);
        // thread/resume may replay an old completion after turn/start was sent but before its reply.
        run.completions = new Map();
        const start = await rpc.request('turn/start', { threadId: t.threadId, model, effort: t.effort,
          approvalPolicy, ...sandboxOverride,
          input: [{ type: 'text', text: marker + '\n' + executionText(t.prompt) + context + recovery }], outputSchema: discussion ? discussionSchema : resultSchema });
        this.recordTurn(t, run, start.turn.id);
        const completed = run.completions.get(start.turn.id);
        delete run.completions;
        if (completed) this.message(t, run, { method:'turn/completed', params:{ turn:completed } });
      } else {
        for (const item of live.items || []) {
          if (item.type === 'commandExecution' && item.status === 'inProgress' && !run.activeCommands.has(item.id))
            this.message(t, run, { method: 'item/started', params: { turnId: live.id, item } });
        }
      }
      t.recovering = false;
      if (!t.intent && !run.fallbackStop) { t.status = 'running'; if (t.current === '正在连接 Codex' || t.current === '核对退出前的执行记录') t.current = 'Codex 正在执行'; }
      this.store.persist(t);
      if (t.intent || run.fallbackStop) await this.interrupt(t, run);
      const finish = await ended;
      if (!t.intent && !run.fallbackStop && !t.savedOutcome) {
        t.savedOutcome = stoppedResult('Codex 执行中断。', finish?.error || '', '检查运行环境后继续原会话。');
        this.store.persist(t);
      }
    } catch (e) {
      if (!t.intent && !run.fallbackStop && !t.savedOutcome) {
        if (t.host && !t.turnPending) t.lease = false;
        t.savedOutcome = stoppedResult(t.host ? t.host + ' 上的执行需要处理。' : 'Codex 需要反重力处理。', e.message,
          '检查错误后继续原任务。');
      }
    } finally {
      clearWatchdogs(run);
      if (run.goalActive && !run.rpc.dead) {
        await Promise.race([
          run.rpc.request('thread/goal/set', { threadId:t.threadId, status:'paused', origin:'automatic' }),
          delay(1000),
        ]).catch(() => {});
      }
      if (run.rpc) await run.rpc.close();
      try {
        if (run.rpc?.targetId && !t.targetId) t.targetId = run.rpc.targetId;
        if (run.rpc?.targetStatus === 'busy' && !t.intent && !run.fallbackStop) {
          t.targetActive = false; t.lease = false; t.status = 'queued';
          t.targetRetryAt = Date.now() + 1400; t.targetBlocker = run.rpc.targetOwner;
          t.current = '等待目标机上其他任务释放目录写锁'; t.savedOutcome = null;
          t.pid = null; t.birth = null; delete t.runStartedAt;
          await this.persistRunEnd(t, run, () => this.store.persist(t));
          this.wakeTargetQueue();
        } else {
          if (run.rpc && t.targetActive) {
            if (!t.intent && !run.fallbackStop && !t.turnPending && !t.threadId && run.rpc.targetStatus !== 'ready') {
              // No turn was sent. Retry a possibly unacknowledged reservation release independently.
              t.targetActive = false; t.lease = false; t.targetReleasePending = true;
            } else await this.confirmStop(t);
          }
          await this.captureDelivery(t);
          await this.persistRunEnd(t, run, () => {
            const state = { ...t };
            if (run.finished) state.turnPending = false;
            if (!state.intent && !state.targetStopPending && run.fallbackStop) state.intent = run.fallbackStop;
            this.settle(state, false);
          });
        }
      } catch (error) {
        console.error('[codex-relay] 执行结束状态写入失败', t.id, error.message);
        closed(error);
        return;
      } finally {
        this.runs.delete(t.id);
      }
      closed();
      this.schedule();
    }
  }

  async executeGoal(t, run, ended, initialPrompt) {
    const { rpc } = run;
    const args = { threadId:t.threadId };
    run.goalMarker = nativeGoalMarker(t.runKey);
    const { goal } = await rpc.request('thread/goal/get', args);
    if (t.intent || run.fallbackStop) return;
    const sameGoal = goal?.objective?.startsWith(run.goalMarker);
    if (sameGoal) {
      run.goalActive = goal.status === 'active';
      run.goalStatus = run.goalActive ? 'active' : undefined;
      const { data } = await rpc.request('thread/turns/list', { ...args, limit:1, itemsView:'full', sortDirection:'desc' });
      if (data[0]?.status === 'inProgress') this.recordTurn(t, run, data[0].id);
      else run.goalTurn = data[0];
      if (!['active','paused'].includes(goal.status) || run.goalTurn?.status === 'failed') {
        this.finishGoal(t, run, goal.status);
        return;
      }
    } else if (t.turnPending && t.recovering) {
      throw Error('无法核对原生 /goal 的执行记录，请先在目标机检查原 Codex 会话。');
    }
    const objective = sameGoal ? goal.objective
      : run.goalMarker + executionText(t.prompt) + (initialPrompt ? this.dependencyContext(t) : '');
    if (objective.length > maxGoalObjective) throw Error('原生 /goal 目标含上游材料超过 4000 字符。请将材料整理到工作区文件并派发简明目标。');
    const queued = run.goalEvents;
    delete run.goalEvents;
    run.watchingTurn = true;
    this.watchTurn(t, run);
    t.status = 'running'; t.current = 'Codex 正在执行 /goal'; t.turnPending = true;
    this.store.persist(t);
    for (const packet of queued) this.message(t, run, packet);
    if (run.finished || t.intent || run.fallbackStop) return;
    if (!run.goalActive) {
      run.goalActive = true;
      await rpc.request('thread/goal/set', { ...args, ...(!sameGoal ? { objective } : {}), status:'active', origin:'user' });
    }
    const finish = await ended;
    if (!t.intent && !run.fallbackStop && !t.savedOutcome) throw Error(finish?.error || 'Codex /goal 连接已中断。');
  }

  finishGoal(t, run, status) {
    if (run.finished || t.intent || run.fallbackStop) return;
    const turn = run.goalTurn;
    if (!turn && status === 'complete') return;
    const text = turn?.items?.filter(item => item.type === 'agentMessage').at(-1)?.text || run.final;
    run.finished = true;
    run.goalActive = status === 'active';
    clearWatchdogs(run);
    t.turnPending = false; t.recovering = false;
    t.savedOutcome = status === 'complete' ? (outcome(text) || {
      outcome:'done', summary:'Codex /goal 已完成，等待负责对话验收。', evidence:clip(text, 4000), next:'',
    }) : stoppedResult('Codex /goal 需要处理。', turn?.error?.message || text || status, '检查目标状态后继续原会话。');
    this.saveObservation(t, run);
    run.end();
  }

  async persistRunEnd(t, run, commit) {
    let retryMs = 250;
    for (;;) {
      try { commit(); return; }
      catch (error) {
        // Explicit stop callers can retry their durable intent immediately. A natural
        // completion has no caller to retry it, so keep its slot and saved result.
        if (this.closing || !Number.isInteger(error.errcode) || ['cancel','takeover'].includes(t.intent?.kind)) throw error;
        if (!run.retryingSettlement) console.error('[codex-relay] 任务结束状态尚未提交，将重试', t.id, error.message);
        run.retryingSettlement = true;
        await delay(retryMs);
        retryMs = Math.min(4000, retryMs * 2);
      }
    }
  }

  watchTurn(t, run) {
    const idle = t.timeouts?.idleTimeoutMs ?? this.idleMs;
    const total = t.timeouts?.timeoutMs;
    run.idleTimer = watchdog(idle, () => this.timeout(t, run, 'rpc_idle', idle,
      'Codex 轮次 RPC 无活动超时，已中断。', `连续 ${idle} 毫秒未收到 Codex RPC 活动。`));
    run.totalTimer = watchdog(total, () => this.timeout(t, run, 'turn_timeout', total,
      'Codex 单轮总耗时超时，已中断。', `本轮已达到 ${total} 毫秒执行时长上限。`));
  }

  timeout(t, run, reason, ms, summary, evidence) {
    if (this.closing || run.finished || t.intent || run.fallbackStop || t.savedOutcome) return;
    const details = stoppedResult(summary, evidence, '检查最后的命令、输出和工作区进度，确认现场后用 resume 继续原任务。');
    this.store.log(t, reason, summary + '\n' + evidence);
    this.markStop(t, 'stall', { ...details, timeoutReason: reason, timeoutMs: ms });
    void this.interrupt(t, run);
  }

  recordTurn(t, run, id) {
    if (id && t.turnId !== id) {
      t.turnId = id;
      this.store.modelBucket(t).turns++;
      t.turns = (t.turns ?? 0) + 1;
    }
    if (!id || id === run.turnId) return;
    run.turnId = id;
    const pending = run.pendingUsage;
    run.pendingUsage = undefined;
    if (pending?.turnId === id) this.recordUsage(t, run, pending);
    else if (pending) run.replayedUsage = this.store.recordUsage(t, pending, { replay: true });
  }

  recordUsage(t, run, payload) {
    if (this.store.recordUsage(t, payload, { first: !run.hasUsage && !run.replayedUsage, resumed: run.resuming })) {
      run.hasUsage = true;
      this.store.preview(t);
    }
  }

  message(t, run, packet) {
    const { method, id, params:p = {} } = packet;
    if (p.threadId && t.threadId && p.threadId !== t.threadId) return;
    if (method === 'thread/started' && run.startingThread && !t.threadId && p.thread?.id) {
      t.threadId = p.thread.id;
      this.saveObservation(t, run);
      return;
    }
    if (id != null) {
      // Native input/approval requests transfer ownership without granting new privileges.
      const detail = [p.reason, p.command, p.message, p.questions?.map(q =>
        [q.question, ...(q.options || []).map(o => typeof o === 'string' ? o : o.label)].join(' / ')).join('\n')].filter(Boolean).join('\n');
      if (!t.intent && !run.fallbackStop) this.markStop(t, 'native', stoppedResult('Codex 正在等待处理 ' + method, detail || method,
        '反重力检查请求、解决阻塞，再向原会话交还处理结果。'));
      void this.interrupt(t, run);
      const result = method.endsWith('requestApproval') && method.includes('/permissions/') ? { permissions: {} }
        : method.endsWith('requestApproval') ? { decision: 'cancel' }
        : method.endsWith('requestUserInput') ? { answers: {} }
        : method === 'mcpServer/elicitation/request' ? { action: 'cancel', content: null } : null;
      run.rpc.send(result ? { id, result } : { id, error: { code: -32601, message: 'Transferred to Antigravity supervisor' } });
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      if (!p.turnId || !p.tokenUsage?.total) return;
      if (run.turnId === p.turnId) this.recordUsage(t, run, p);
      else if (!run.turnId) run.pendingUsage = p;
      return;
    }
    if (t.goalMode && ['turn/started','turn/completed','thread/goal/updated','thread/goal/cleared'].includes(method)) {
      if (run.goalEvents) run.goalEvents.push(packet);
      else if (run.watchingTurn && !run.finished) this.goalMessage(t, run, method, p);
      return;
    }
    if (p.turnId && t.turnId && p.turnId !== t.turnId) return;
    if (run.completions && method === 'turn/completed') {
      run.completions.set(p.turn.id, p.turn);
      return;
    }
    if (!run.watchingTurn && (method === 'turn/completed' || method === 'turn/started')) return;
    if (method === 'turn/started') {
      if (run.completions && !hasRunMarker(p.turn, '[codex-relay:' + t.runKey + ']')) return;
      if (!run.completions && run.turnId !== p.turn.id) return;
      this.recordTurn(t, run, p.turn.id); this.saveObservation(t, run);
      if (t.intent || run.fallbackStop) void this.interrupt(t, run);
      return;
    }
    if (method === 'turn/completed') {
      if (t.turnId && p.turn.id !== t.turnId) return;
      this.recordTurn(t, run, p.turn.id);
      run.finished = true;
      clearWatchdogs(run);
      if (!t.intent && !run.fallbackStop) {
        t.turnPending = false;
        const text = p.turn.items?.filter(i => i.type === 'agentMessage').at(-1)?.text || run.final;
        t.savedOutcome = p.turn.status === 'completed' ? outcome(text) ||
          stoppedResult('Codex 已结束，交付结果需要核对。', text || '缺少结构化结果。')
          : stoppedResult('Codex 轮次' + (p.turn.status === 'failed' ? '失败' : '中断'), p.turn.error?.message || run.final);
        this.saveObservation(t, run);
      }
      run.end(); return;
    }
    if (method === 'turn/diff/updated') {
      if (p.turnId && typeof p.diff === 'string') {
        if (run.rawDiff?.turnId === p.turnId && run.rawDiff.value === p.diff) return;
        recordDiff(t, p.turnId, p.diff);
        run.rawDiff = { turnId:p.turnId, value:p.diff };
        this.store.preview(t);
      }
      return;
    }
    const item = p.item || {}, finished = method === 'item/completed';
    if (finished && item.type === 'fileChange' && (!item.status || item.status === 'completed') &&
        item.changes?.length && !run.fileChangeIds.has(item.id)) {
      run.fileChangeIds.add(item.id);
      recordFileChanges(t, p.turnId ?? t.turnId, item.changes);
      this.store.preview(t);
    }
    if (t.intent || run.fallbackStop) return;
    if (method === 'error' && p.willRetry) {
      t.current = 'Codex 正在重试 · ' + clip(p.error?.message || p.message, 350);
      this.store.log(t,'retry',t.current); this.saveObservation(t, run); return;
    }
    if (method === 'item/commandExecution/outputDelta') {
      const ongoing = run.activeCommands.get(p.itemId);
      ongoing?.timer?.refresh();
      const command = ongoing?.command || t.commands.find(command => command.id === p.itemId);
      if (command) {
        command.output = tail(command.output + p.delta);
        this.store.preview(t);
      }
      return;
    }
    if (!['item/started', 'item/completed'].includes(method) &&
        !(method === 'item/updated' && p.item?.type === 'commandExecution')) return;
    if (item.type === 'agentMessage' && finished) {
      run.final = item.text || '';
      if (item.phase !== 'final_answer' && !outcome(item.text)) {
        t.current = clip(item.text, 400); this.store.log(t, 'message', t.current);
      }
    } else if (item.type === 'commandExecution') {
      const index = t.commands.findIndex(command => command.id === item.id);
      const ongoing = run.activeCommands.get(item.id);
      const previous = ongoing?.command || t.commands[index];
      const command = { id: item.id, text: clip(item.command ?? previous?.text, 1200), status: item.status ?? previous?.status,
        code: item.exitCode ?? previous?.code ?? null, output: tail(item.aggregatedOutput || previous?.output) };
      ongoing?.timer?.clear();
      run.activeCommands.delete(item.id);
      if (!finished && !run.finished && command.status === 'inProgress') {
        const ms = t.timeouts?.commandTimeoutMs ?? this.commandIdleMs;
        const timer = watchdog(ms, () => this.timeout(t, run, 'command_idle', ms, 'Codex 命令长时间无输出卡死，已中断。',
          `连续 ${ms} 毫秒未收到命令输出或状态更新。\n命令：${clip(command.text, 900)}\n最后输出：${tail(command.output, 1200) || '（无）'}`));
        run.activeCommands.set(item.id, { command, timer });
      }
      if (index < 0 && run.commandIds.has(item.id)) return;
      run.commandIds.add(item.id);
      if (index >= 0) t.commands[index] = command;
      else {
        t.commands.push(command);
        if (t.commands.length > maxRecentCommands) t.commands.shift();
      }
      t.command = t.commands.at(-1);
      t.current = finished ? '命令结束，Codex 正在分析结果' : clip(command.text, 400);
      if (method !== 'item/updated') this.store.log(t, 'command', (finished ? '结束 ' + (item.exitCode ?? command.status) : '执行') + ' · ' + command.text);
    } else if (item.type === 'fileChange') {
      t.current = (finished ? '已处理文件 ' : '正在修改 ') + (item.changes || []).map(c => c.path).join('、');
      this.store.log(t, 'file', t.current);
    } else if (item.type === 'mcpToolCall' || item.type === 'webSearch') {
      t.current = (finished ? '已完成 ' : '正在执行 ') + (item.tool || item.query || item.type);
      this.store.log(t, 'tool', t.current);
    } else return;
    this.saveObservation(t, run);
  }

  goalMessage(t, run, method, params) {
    if (method === 'thread/goal/cleared') {
      this.finishGoal(t, run, 'cleared');
    } else if (method === 'thread/goal/updated') {
      if (!params.goal.objective?.startsWith(run.goalMarker)) return;
      const status = params.goal.status;
      run.goalStatus = status;
      run.goalActive = status === 'active';
      if (status !== 'active' && run.goalTurn && (!params.turnId || params.turnId === run.goalTurn.id))
        this.finishGoal(t, run, status);
    } else if (method === 'turn/started') {
      if (run.turnId === params.turn.id) return;
      run.goalTurn = null;
      run.final = '';
      this.recordTurn(t, run, params.turn.id);
      this.saveObservation(t, run);
      if (t.intent || run.fallbackStop) void this.interrupt(t, run);
    } else if (!run.turnId || params.turn.id === run.turnId) {
      this.recordTurn(t, run, params.turn.id);
      run.goalTurn = params.turn;
      if (params.turn.status !== 'completed' || run.goalStatus && run.goalStatus !== 'active')
        this.finishGoal(t, run, run.goalStatus ?? 'active');
    }
  }

  saveObservation(t, run) {
    // These events describe work that already happened. Retry the latest snapshot,
    // never the RPC or event handler that produced its commands and counters.
    if (run.nextObservationWrite > Date.now()) { this.store.preview(t); return; }
    try { this.store.persist(t); run.nextObservationWrite = 0; }
    catch (error) {
      if (!Number.isInteger(error.errcode)) throw error;
      if (!run.nextObservationWrite) console.error('[codex-relay] 执行事件等待存储恢复', t.id, error.message);
      run.nextObservationWrite = Date.now() + 1000;
      this.store.preview(t);
    }
  }

  markStop(t, kind, details) {
    const run = this.runs.get(t.id), intent = {kind,details};
    try { this.store.persist({ ...t, intent, status:'stopping', current:'等待 Codex 停止写入' }); }
    catch (error) {
      if (!run || !Number.isInteger(error.errcode)) throw error;
      // Deny native requests and interrupt overdue commands even while SQLite is
      // unavailable. The terminal transaction can commit this same local intent.
      run.fallbackStop = intent;
      console.error('[codex-relay] 停止意图等待存储恢复', t.id, error.message);
    }
    if (run) clearWatchdogs(run);
  }

  async interrupt(t, run) {
    if (!run.rpc) return;
    if (!run.interruptSent && t.threadId && t.turnId) {
      run.interruptSent = true;
      run.rpc.request('turn/interrupt', { threadId: t.threadId, turnId: t.turnId }).catch(() => {});
    }
    if (run.interrupting) return;
    run.interrupting = true;
    // A disconnected or wedged CLI must relinquish the workspace before takeover returns.
    const timer = setTimeout(() => { run.rpc.close().catch(() => {}); run.end(); }, 2500);
    try { await run.ended; } finally { clearTimeout(timer); }
  }

  settle(task, afterCrash) {
    const { task:next, notice, message } = this.settlement(taskDraft(task), afterCrash);
    const live = this.store.persist(next, notice, message);
    if (live.targetReleasePending) void this.releaseTarget(live);
    if (live.status === 'cancelled') this.cleanupFinishedWorktree(live);
  }

  settlement(t, afterCrash) {
    const intent = t.intent;
    if (t.runStartedAt) {
      t.finishedAt = afterCrash ? t.updated : now();
      const elapsed = Math.max(0, Date.parse(t.finishedAt) - Date.parse(t.runStartedAt));
      if (t.modelUsage) t.modelUsage = structuredClone(t.modelUsage);
      this.store.modelBucket(t).durationMs += elapsed;
      t.durationMs = (t.durationMs ?? 0) + elapsed;
      delete t.runStartedAt;
    }
    t.pid = null; t.birth = null;
    let notify = false, message = null;
    if (intent?.kind === 'cancel') {
      t.status = 'cancelled'; t.lease = false; t.current = '任务已取消';
      this.store.log(t, 'cancelled', intent.details || t.current);
    } else if (intent?.kind === 'takeover') {
      t.status = 'host'; t.current = '反重力正在临时排障'; this.store.log(t, 'host', intent.details);
    } else if ((!intent || intent.kind === 'shutdown') && t.resumePlan?.kind === 'followup' && !t.turnPending && !t.targetStopPending && t.savedOutcome) {
      // Commit the handoff before the new RPC. Crash recovery will now search for the new marker.
      const plan = t.resumePlan;
      const reply = discussionReply(t, t.savedOutcome);
      message = [reply, plan.question].filter(Boolean);
      t.runKey = plan.runKey; t.prompt = plan.prompt; t.turnId = null; t.turnIntent = 'followup';
      t.recovering = false; t.status = 'queued'; t.current = '等待执行追加指令';
      delete t.resumePlan;
    } else if (intent?.kind === 'native' || intent?.kind === 'stall' || t.savedOutcome) {
      t.result = ['native', 'stall'].includes(intent?.kind) ? intent.details : t.savedOutcome;
      if (intent?.kind === 'stall') {
        t.lease = false;
        if (t.delegateOrigin) {
          t.delegateOrigin = null; t.awaitingDelegate = false;
          this.store.log(t, 'handover', '讨论轮次超时，控制权已交还主对话');
        }
      }
      t.status = t.result.outcome === 'done' ? 'review' : 'blocked';
      if (!t.turnPending && t.resumePlan?.kind === 'recover') delete t.resumePlan;
      t.current = t.result.summary; this.store.log(t, t.status, t.current); notify = true;
      if (t.savedOutcome) message = discussionReply(t, t.result);
    } else if (intent?.kind === 'shutdown' || afterCrash) {
      t.status = 'queued'; t.recovering = true; t.current = '已保存，重开后继续原任务';
    } else {
      t.status = 'blocked'; t.result = stoppedResult('执行意外停止。'); t.current = t.result.summary; notify = true;
    }
    t.savedOutcome = null; t.intent = null;
    if (t.targetEpoch && !t.targetStopPending && !t.lease) t.targetReleasePending = true;
    return { task:t, notice:notify, message };
  }

  cleanupFinishedWorktree(task) {
    if (!task.worktreePath || task.worktreeCleanedAt) return;
    const t = taskDraft(task);
    try {
      removeWorktree(t);
      t.worktreeCleanedAt = now(); t.worktreeCleanupError = null;
    } catch (error) {
      const detail = clip(error.message);
      if (t.worktreeCleanupError === detail) return;
      t.worktreeCleanupError = detail;
      this.store.log(t, 'worktree_cleanup', detail);
    }
    this.store.persist(t);
  }

  async captureDelivery(task) {
    if (!task.worktree || task.intent || task.savedOutcome?.outcome !== 'done') return;
    try {
      const result = await runWorktreeJob('capture', task);
      Object.assign(task, result.fields);
    } catch (error) {
      task.savedOutcome = stoppedResult('采集 Worktree Diff 失败。', error.message, '请检查任务 Worktree 后续跑。');
    }
  }

  async cleanupAcceptedWorktree(task) {
    if (task.recoveryWorktree || !task.worktreePath || task.worktreeCleanedAt) return;
    try {
      const { result:archive } = await runWorktreeJob('cleanup', task);
      if (archive) task.worktreeArchive = archive;
      task.worktreeCleanedAt = now(); task.worktreeCleanupError = null;
    } catch (error) {
      if (task.worktreeCleanupError === error.message) return;
      task.worktreeCleanupError = error.message;
      this.store.log(task, 'worktree_cleanup', error.message);
    }
    this.store.persist(task);
  }

  retireRestoredAcceptance(task) {
    const op = task.worktreeAcceptance;
    if (op?.status !== 'running' && !op?.releasePending) return false;
    // A backup copies the original worker's intent and operation ID, never its authority to replay or release it.
    const next = { ...task, worktreeAcceptance:{ ...op, status:'manual', releasePending:false },
      mergeStatus:'blocked', mergeError:'恢复副本需要人工核查并合入原仓库，再使用 skip 验收。' };
    delete next.reviewedNoticeId;
    this.store.persist(next);
    return true;
  }

  newAcceptanceAttempt(task, note) {
    assertMergeSource(task);
    const epoch = (task.worktreeEpoch ?? 0) + 1;
    const next = { ...task, worktreeEpoch:epoch, worktreeAcceptance:{
      id:task.noticeId, noticeId:task.noticeId, status:'running', epoch, releasePending:true, note,
    } };
    this.store.persist(next);
    return next;
  }

  async releaseAcceptanceTarget(task) {
    const op = task.worktreeAcceptance;
    if (task.recoveryWorktree || !op?.releasePending) return;
    await releaseTarget(task.repoRoot, 'merge/' + task.id, op.epoch);
    const latest = this.store.tasks.get(task.id);
    if (latest.worktreeAcceptance?.epoch === op.epoch && latest.worktreeAcceptance.releasePending)
      this.store.persist({ ...latest, worktreeAcceptance:{ ...latest.worktreeAcceptance, releasePending:false } });
  }

  queueAcceptance(task) {
    const pending = this.acceptances.get(task.id);
    if (pending) return pending;
    const repo = task.repoRoot;
    const prior = this.repoAcceptances.get(repo) ?? Promise.resolve();
    // Keep this operation in the queue while releasing its target-machine lease. A restart can replay this release.
    const operation = prior.catch(() => {}).then(async () => {
      try { return await this.finishAcceptance(task.id); }
      finally { await this.releaseAcceptanceTarget(this.store.tasks.get(task.id)); }
    }).finally(() => {
      this.acceptances.delete(task.id);
      if (this.repoAcceptances.get(repo) === operation) this.repoAcceptances.delete(repo);
      this.schedule();
    });
    this.acceptances.set(task.id, operation);
    this.repoAcceptances.set(repo, operation);
    return operation;
  }

  acceptanceResult(task, wait) {
    const operation = this.queueAcceptance(task);
    if (wait !== false) return operation;
    void operation.catch(() => {}); // Errors and the operation ID are available through relay_inspect.
    return this.store.view(task, true);
  }

  async finishAcceptance(id) {
    const task = this.store.tasks.get(id), operation = task.worktreeAcceptance;
    assertMergeSource(task);
    if (task.status !== 'review' || task.noticeId !== operation.noticeId || task.reviewedNoticeId !== operation.noticeId)
      throw Error('工作树验收事件已改变。');
    let commit;
    try {
      const writers = this.store.writeOwners().filter(other => !other.host && (active.has(other.status) || other.status === 'host') &&
        (inside(task.repoRoot, other.cwd) || inside(other.cwd, task.repoRoot)));
      if (writers.length) throw Object.assign(Error('主工作区有共享写任务正在执行或由反重力接手，请等写入停止后重新验收。'), { mergeStatus:'blocked' });
      await reserveTarget(task.repoRoot, 'merge/' + task.id, operation.epoch);
      ({ result:commit } = await runWorktreeJob('merge', task));
    } catch (error) {
      const changed = error.mergeStatus === 'changed';
      const next = { ...this.store.tasks.get(id), ...error.fields, events:[...task.events],
        mergeStatus:error.mergeStatus || 'failed', mergeError:clip(error.message), conflicts:error.conflicts ?? [],
        worktreeAcceptance:{ ...operation, status:changed ? 'superseded' : 'failed' } };
      if (changed) delete next.reviewedNoticeId;
      this.store.log(next, 'worktree_merge', next.mergeError);
      this.store.persist(next, changed);
      throw Object.assign(Error(next.mergeError + (next.conflicts.length ? '\n涉及文件 ' + next.conflicts.join('、') : '') +
        '\n任务 Worktree ' + next.worktreePath + '\n任务分支 ' + next.worktreeBranch), { details:{
        id, status:next.status, repoRoot:next.repoRoot, worktreePath:next.worktreePath, worktreeBranch:next.worktreeBranch,
        mergeStatus:next.mergeStatus, mergeError:next.mergeError, conflicts:next.conflicts,
        noticeId:next.noticeId, worktreeAcceptance:next.worktreeAcceptance,
      } });
    }
    // Keep the durable intent until both Git and the task commit agree. Recovery uses the recorded Git ref.
    const done = { ...this.store.tasks.get(id), status:'done', current:clip(operation.note), lease:false,
      mergeStatus:'merged', mergeError:null, conflicts:[], worktreeAcceptance:{ ...operation, status:'done', commit },
      events:[...task.events] };
    this.store.log(done, 'accepted', done.current);
    this.store.persist(done);
    await this.cleanupAcceptedWorktree(done);
    return this.store.view(done, true);
  }

  queuedCancellations(root) {
    const changes = [];
    const downstreams = new Map();
    for (const task of this.store.tasks.values()) {
      if (task.origin !== root.origin) continue;
      for (const id of task.dependsOn || []) {
        if (!downstreams.has(id)) downstreams.set(id, []);
        downstreams.get(id).push(task);
      }
    }
    const visited = new Set([root.id]);
    const details = `从上游任务「${taskLabel(root)}」(${root.id}) 级联取消排队任务。`;
    for (const id of visited) {
      for (const task of downstreams.get(id) || []) {
        if (visited.has(task.id)) continue;
        visited.add(task.id);
        if (task.status !== 'queued') continue;
        changes.push(this.settlement({ ...taskDraft(task), delegateOrigin:null, awaitingDelegate:false,
          intent:{ kind:'cancel', details } }, false));
      }
    }
    return changes;
  }

  async control(a) {
    const caller = owner(a);
    let t = this.store.tasks.get(a.id);
    if (!t) throw Error('当前反重力对话没有这项派单。');
    const main = t.origin === caller;
    const discussion = t.kind === 'discussion';
    if (discussion && !main && ['accept', 'cancel'].includes(a.action))
      throw Error('只有主对话可以验收或取消讨论。请先调用 handover 交还主对话。');
    if (a.action !== 'claim' && !main && t.delegateOrigin !== caller) throw Error('当前反重力对话没有这项派单。');
    if ((a.action === 'claim' || a.action === 'handover') && !discussion) throw Error('只有讨论任务支持认领和交接。');
    if (!main && !['claim', 'handover', 'resume'].includes(a.action)) throw Error('此操作仅限主对话。');
    if (a.delegate !== undefined && (a.delegate !== 'subagent' || !main || !discussion || a.action !== 'resume'))
      throw Error('delegate: subagent 仅用于主对话重新委托讨论续跑。');
    if (main && t.reviewRequired && t.status === 'review' && ['accept', 'resume'].includes(a.action) && t.reviewedRunKey !== t.runKey)
      throw Error('请先用 relay_inspect(id, review: true) 开始本轮主对话审核。');
    if (a.note !== undefined) a = { ...a, note: executionText(a.note) };
    if (a.resumeIntent !== undefined && (a.action !== 'resume' || !['recover', 'followup'].includes(a.resumeIntent)))
      throw Error('resumeIntent 仅用于 resume，取值为 recover 或 followup。');
    if (a.action !== 'resume' && (a.permission !== undefined || a.sandbox !== undefined || a.approvalPolicy !== undefined))
      throw Error('会话权限参数仅用于 resume。');
    if (a.action !== 'resume' && timeoutKeys.some(key => a[key] !== undefined)) throw Error('超时参数仅用于 resume。');
    if (a.action !== 'resume' && a.notifyGroup !== undefined) throw Error('notifyGroup 仅用于派单或续跑。');
    if (a.waitForMerge !== undefined && (a.action !== 'accept' || !t.worktree || a.mergeStrategy === 'skip'))
      throw Error('waitForMerge 仅用于工作树合并验收。');
    if (a.mergeStrategy !== undefined && (a.action !== 'accept' || !t.worktree || !['merge', 'skip'].includes(a.mergeStrategy)))
      throw Error('mergeStrategy 仅用于 Worktree 任务的 accept，取值为 merge 或 skip。');
    if (a.action === 'claim' && t.delegateOrigin !== caller) {
      const { origin, runKey } = t;
      const version = this.store.taskVersion(a.id);
      await requireDirectChild(origin, caller);
      if (this.closing) throw Error('反重力正在关闭，进度已保存。');
      t = this.store.tasks.get(a.id);
      if (!t || t.origin !== origin) throw Error('任务归属已变更，请重新检查任务。');
      if (terminal.has(t.status)) throw Error('讨论已结束，无法认领。');
      if (this.store.taskVersion(a.id) !== version && !(t.delegateOrigin === caller && t.runKey === runKey))
        throw Error('讨论在认领期间已变更，请重新检查任务。');
    }
    if (a.expectedNotice && a.expectedNotice !== t.noticeId) throw Error('这条通知已过期，请检查任务的最新状态。');
    if (t.recoveryWorktree) {
      if (this.retireRestoredAcceptance(t)) return this.control(a);
      if (a.action === 'accept' && t.status !== 'done' && a.mergeStrategy !== 'skip') assertMergeSource(t);
    }
    if (this.acceptances.has(t.id)) {
      if (a.action === 'accept' && a.mergeStrategy !== 'skip' && a.expectedNotice === t.noticeId)
        return this.acceptanceResult(t, a.waitForMerge);
      throw Error('这项工作树验收正在进行，请用 relay_inspect 查看操作状态。');
    }
    if (t.worktreeAcceptance?.releasePending) {
      // A failed IPC reply can leave a retained lease even after the Git result was committed.
      await this.releaseAcceptanceTarget(t);
      return this.control(a);
    }
    if (t.worktreeAcceptance?.status === 'running') {
      if (a.action !== 'accept' || a.mergeStrategy === 'skip' || a.expectedNotice !== t.noticeId)
        throw Error('上次工作树验收需要恢复，请使用原事件重新提交验收。');
      return this.acceptanceResult(this.newAcceptanceAttempt(t, t.worktreeAcceptance.note), a.waitForMerge);
    }
    const live = t, run = this.runs.get(t.id);
    t = taskDraft(live);
    if (a.action === 'claim') {
      if (terminal.has(t.status)) throw Error('讨论已结束，无法认领。');
      if (t.delegateOrigin === caller) return this.store.view(t, true);
      if (t.delegateOrigin) throw Error('讨论已由另一位子代理认领。');
      if (t.status !== 'queued' || !t.awaitingDelegate) throw Error('讨论当前未等待子代理认领。');
      t.delegateOrigin = caller; t.awaitingDelegate = false;
      t.delegateReplyRoute = a.replyRoute;
      const note = a.note?.trim();
      const nextTurn = t.resumePlan?.kind === 'followup' ? t.resumePlan : t;
      if (note) {
        if (!t.threadId) t.initialRunKey = t.runKey;
        nextTurn.prompt += '\n\n反重力子代理认领时补充的材料\n' + note;
        if (nextTurn.question) nextTurn.question.text = nextTurn.prompt;
      }
      this.store.log(t, 'delegate', '直系子代理已认领讨论 ' + caller);
      this.store.persist(t, false, note && nextTurn === t ? { key:t.runKey+'/question', speaker:'反重力', actor:'main', text:t.prompt, amend:true } : null);
      this.schedule();
    } else if (a.action === 'handover') {
      if (terminal.has(t.status) || (!main && !['queued', 'review', 'blocked', 'waiting_user'].includes(t.status)))
        throw Error('子代理须等待当前轮次结束后交接。主对话可收回未结束的讨论。');
      const notify = !!t.delegateOrigin && ['review', 'blocked'].includes(t.status);
      t.delegateOrigin = null; t.awaitingDelegate = false;
      const note = a.note?.trim();
      if (note) t.handoff = { note, by: caller, at: now() };
      this.store.log(t, 'handover', main ? '主对话已收回讨论控制权' : '子代理已交还讨论控制权');
      this.store.persist(t, notify);
      if (t.status === 'queued') this.schedule();
    } else if (a.action === 'steer') {
      if (t.status !== 'running' || !run || run.fallbackStop || !a.note?.trim()) throw Error('补充指令需要运行中的 Codex 和指令内容。');
      run.idleTimer?.refresh();
      await run.rpc.request('turn/steer', { threadId: t.threadId, expectedTurnId: t.turnId, input: [{ type: 'text', text: a.note }] });
      const current = this.store.tasks.get(a.id);
      if (current?.origin !== caller || current.status !== 'running' || current.turnId !== t.turnId ||
          current.runKey !== t.runKey || this.runs.get(a.id) !== run)
        throw Error('指令返回时任务归属或轮次已变更，请检查最新状态。');
      t = taskDraft(current);
      this.store.log(t, 'host', a.note); this.store.persist(t);
    } else if (a.action === 'cancel' || a.action === 'takeover') {
      const cascade = a.action === 'cancel' && a.cascade;
      const alreadyStopped = a.action === 'cancel' ? terminal.has(t.status) : t.status === 'host';
      const changes = cascade ? this.queuedCancellations(t) : [];
      const needsStop = !run && !alreadyStopped && (t.targetStopPending || t.targetActive ||
        t.host && t.mode === 'write' && !t.targetEpoch && t.turnPending);
      if (!alreadyStopped) {
        if (terminal.has(t.status) || (a.action === 'takeover' && !t.lease)) throw Error('任务尚未获得工作目录，或已结束。');
        if (t.status === 'stopping' && (run || t.intent?.kind !== a.action))
          throw Error('正在停止 Codex，请待此次接手调用完成。');
        if (discussion) { t.delegateOrigin = null; t.awaitingDelegate = false; }
        if (t.status !== 'stopping') t.intent = { kind:a.action, details:a.note || '' };
        if (run || needsStop) {
          t.status = 'stopping'; t.current = '等待 Codex 停止写入';
          changes.unshift({ task:t });
        } else changes.unshift(this.settlement(t, false));
      }
      const committed = this.store.persistAll(changes);
      if (run && !alreadyStopped) {
        clearWatchdogs(run);
        void this.interrupt(live, run);
        const error = await run.closed;
        if (error) throw error;
        if (live.origin !== caller) throw Error('任务归属已变更，请重新检查任务。');
      }
      if (needsStop) {
        const version = this.store.taskVersion(live.id);
        const stopping = taskDraft(live);
        await this.confirmStop(stopping);
        if (this.store.taskVersion(live.id) === version) this.settle(stopping, false);
      }
      for (const task of committed) {
        if (task.targetReleasePending) void this.releaseTarget(task);
        if (task.status === 'cancelled') this.cleanupFinishedWorktree(task);
      }
      if (alreadyStopped) {
        if (live.status === 'cancelled') this.cleanupFinishedWorktree(live);
        return this.store.view(live);
      }
      this.schedule();
    } else if (a.action === 'resume') {
      const reopening = t.status === 'done';
      if (!(['host', 'blocked', 'waiting_user', 'review'].includes(t.status) || reopening && t.threadId) || !a.note?.trim())
        throw Error('继续任务需要原任务和具体的新线索或用户答复。');
      if (a.resumeIntent === 'recover' && ['done', 'review'].includes(t.status) && !needsReconciliation(t))
        return this.store.view(t, true);
      if (a.replyRoute) {
        if (main) t.replyRoute ??= a.replyRoute;
        else t.delegateReplyRoute ??= a.replyRoute;
      }
      const reconciling = needsReconciliation(t) || a.resumeIntent === 'recover';
      if (reconciling && !t.threadId) throw Error('原任务还没有可核对的 Codex 会话。');
      // An existing native thread already contains its original task.
      const prompt = (t.threadId ? '' : t.goal + '\n\n') + (discussion ? '追问：' : '继续指令：') + a.note;
      const handedBack = ['host', 'waiting_user'].includes(t.status) ||
        t.result?.summary?.startsWith('Codex 正在等待处理 ');
      const followup = a.resumeIntent === 'followup' || (!a.resumeIntent && (!reconciling || handedBack));
      if (followup && t.resumePlan?.kind === 'followup') {
        const legacy = discussion ? `反重力${main ? '主对话' : '子代理'}对上一轮的追问或新证据：\n`
          : '本轮仅执行追加工作。\n继续指令：';
        if (![prompt, legacy + a.note].includes(executionText(t.resumePlan.prompt)))
          throw Error('原会话已有待执行的追加指令。请先用 recover 重连。');
      }
      const access = taskPermission(a, t.mode, discussion, t);
      const timeouts = timeoutOptions(a, t.timeouts);
      const notifyGroup = a.notifyGroup === undefined ? t.notifyGroup : checkedNotifyGroup(a.notifyGroup);
      if (discussion) {
        if (a.difficulty !== undefined || (a.model !== undefined && a.model !== astra) ||
            (a.effort !== undefined && a.effort !== 'max')) throw Error('讨论固定使用 Astra/max，且不接受编码难度。');
        if (main) { t.delegateOrigin = null; t.awaitingDelegate = a.delegate === 'subagent'; }
      } else {
        const profile = codingProfile(a.difficulty, a.effort, t, a.model);
        if (!t.modelUsage && (t.turns || t.durationMs)) this.store.modelBucket(t);
        // Old checkpoints lack the model needed to attribute resumed usage replays.
        if (t.threadUsage && !t.threadUsage.model) t.threadUsage = { ...t.threadUsage, model:t.model };
        Object.assign(t, profile);
      }
      const legacyAccess = sessionPermission({ mode:t.mode });
      t.initialSandbox ??= legacyAccess.sandbox;
      t.initialApprovalPolicy ??= legacyAccess.approvalPolicy;
      Object.assign(t, access);
      t.timeouts = timeouts;
      if (notifyGroup) t.notifyGroup = notifyGroup;
      else delete t.notifyGroup;
      if (t.worktree) {
        delete t.worktreeAcceptance;
        delete t.worktreeReviewDelta;
        delete t.deliveryTree;
      }
      if (reopening && t.worktree) {
        t.mergeStatus = null; t.mergeError = null; t.conflicts = [];
        // An accepted worktree can be recreated at the same location from the current HEAD.
        if (t.worktreeCleanedAt) {
          t.worktreePath = null; t.worktreeCleanedAt = null; t.worktreeCleanupError = null;
        }
      }
      const nextKey = followup ? t.resumePlan?.runKey ?? randomUUID() : null;
      const question = discussion && followup ? { key:nextKey + '/question', speaker:'反重力',
        actor:main ? 'main' : 'subagent', text:a.note } : null;
      if (reconciling) {
        if (t.resumePlan?.kind !== 'followup')
          t.resumePlan = followup ? { kind:'followup', runKey:nextKey, prompt, question } : { kind:'recover' };
        t.turnPending = true;
      } else {
        t.prompt = prompt; t.turnIntent = 'followup';
        t.runKey = nextKey; t.turnId = null;
      }
      t.intent = null; t.recovering = reconciling; t.status = 'queued'; t.current = '等待继续执行';
      t.result = null; t.noticeId = null; t.delivery = null; t.deliveryError = '';
      delete t.reviewedNoticeId;
      this.store.log(t, 'host', a.note);
      this.store.persist(t, false, reconciling ? null : question);
      this.schedule();
    } else if (a.action === 'ask_user') {
      if (!['blocked', 'host', 'review', 'waiting_user'].includes(t.status) || !a.note?.trim()) throw Error('请先接手阻塞，并提供需要用户回答的问题。');
      if (discussion) { t.delegateOrigin = null; t.awaitingDelegate = false; }
      t.status = 'waiting_user'; t.current = clip(a.note); this.store.log(t, 'user', a.note); this.store.persist(t);
    } else if (a.action === 'accept') {
      if (t.status === 'done') {
        if (t.mergeStatus === 'merged') await this.cleanupAcceptedWorktree(live);
        return this.store.view(live);
      }
      if (t.status !== 'review') throw Error('只有 Codex 已交付并待验收的任务可以标为完成。');
      if (discussion && !a.note?.trim()) throw Error('结束讨论前，请写出主对话独立综合后的结论或仍存的分歧。');
      if (!discussion) {
        if (!a.expectedNotice || t.reviewedNoticeId !== t.noticeId)
          throw Error('请先用 relay_inspect(id, review: true, expectedNotice) 核对这笔任务的当前结果。');
        if (!a.note?.trim()) throw Error('验收需要记录实际核对的依据和结论。');
      }
      if (t.worktree && a.mergeStrategy !== 'skip') {
        const accepting = this.newAcceptanceAttempt(t, a.note);
        return this.acceptanceResult(accepting, a.waitForMerge);
      }
      const accepted = { ...t, events: [...t.events] };
      if (discussion) { accepted.delegateOrigin = null; accepted.awaitingDelegate = false; }
      if (accepted.worktree) Object.assign(accepted, { mergeStatus:'skipped', mergeError:null, conflicts:[] });
      if (accepted.targetEpoch) accepted.targetReleasePending = true;
      accepted.status = 'done'; accepted.current = clip(a.note); accepted.lease = false;
      this.store.log(accepted, 'accepted', accepted.current);
      this.store.persist(accepted, false, discussion ? { key:t.runKey+'/conclusion', speaker:'反重力', actor:'main', text:a.note } : null);
      if (accepted.targetReleasePending) void this.releaseTarget(accepted);
      this.schedule();
    } else throw Error('未知操作。');
    return this.controlResult(live, true);
  }

  async stop() {
    this.closing = true; clearTimeout(this.targetWake);
    await Promise.allSettled(this.acceptances.values());
    for (const retry of this.startRetries.values()) clearTimeout(retry.timer);
    this.startRetries.clear();
    const stops = await Promise.allSettled([...this.runs].map(async ([id, run]) => {
      const t = this.store.tasks.get(id);
      if (!t.intent && !run.fallbackStop && !t.savedOutcome) this.markStop(t, 'shutdown', '');
      void this.interrupt(t, run);
      const error = await run.closed;
      if (error) throw error;
    }));
    await Promise.all(this.targetReleases.values());
    const failed = stops.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
  }
}
