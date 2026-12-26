import { dispatcherLabel } from '../reply-route.mjs';
import { randomUUID } from 'node:crypto';
import { controlNoteLimit } from '../task-contract.mjs';
import { codingProfile, discussionProfile, sessionPermission } from '../models.mjs';
import { clip, now, taskLabel, terminal } from '../store.mjs';
import { requireDirectChild } from '../lineage.mjs';
import { assertMergeSource } from '../worktrees.mjs';
import { executionText } from '../prompt-scope.mjs';
import { claimDiscussion, discussionHost, discussionReply, handoverDiscussion } from './discussion.mjs';
import { needsReconciliation } from './recovery.mjs';
import { checkedNotifyGroup, owner, stoppedResult, taskDraft, taskPermission } from './task.mjs';
import { clearWatchdogs, timeoutKeys, timeoutOptions } from './timeouts.mjs';

const batchFields = new Set(['action','items','origin','roots','hostProof','replyRoute','desktopReadOnly','include']);
const acceptanceFields = new Set(['id','expectedNotice','note','mergeStrategy']);
const acceptanceId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const control = {
  settle(task, afterCrash) {
    const { task:next, notice, message } = this.settlement(taskDraft(task), afterCrash);
    const live = this.store.persist(next, notice, message);
    if (live.targetReleasePending) void this.releaseTarget(live);
    if (live.status === 'cancelled') this.cleanupFinishedWorktree(live);
  },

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
      t.status = 'host'; t.current = dispatcherLabel(t) + '正在临时排障'; this.store.log(t, 'host', intent.details);
    } else if ((!intent || intent.kind === 'shutdown') && t.resumePlan?.kind === 'followup' && !t.turnPending && !t.targetStopPending && t.savedOutcome) {
      // Commit the handoff before the new RPC. Crash recovery will now search for the new marker.
      const plan = t.resumePlan;
      const reply = discussionReply(t, t.savedOutcome);
      message = [reply, plan.question].filter(Boolean);
      if (plan.profile) Object.assign(t, plan.profile);
      t.runKey = plan.runKey; t.prompt = plan.prompt; t.turnId = null; t.turnIntent = 'followup';
      t.recovering = false; t.status = 'queued'; t.current = '等待执行追加指令';
      delete t.resumePlan;
      delete t.reconciliation;
    } else if (intent?.kind === 'native' || intent?.kind === 'stall' || t.savedOutcome) {
      t.result = ['native', 'stall'].includes(intent?.kind) ? intent.details : t.savedOutcome;
      if (intent?.kind === 'stall') {
        t.lease = false;
        if (t.delegateOrigin) {
          t.delegateOrigin = null; t.awaitingDelegate = false;
          this.store.log(t, 'handover', '讨论轮次超时，控制权已交还主对话');
        }
      }
      t.fullResult = true;
      t.status = t.result.outcome === 'done' ? 'review' : 'blocked';
      if (!t.turnPending && t.resumePlan?.kind === 'recover') delete t.resumePlan;
      t.current = clip(t.result.summary, 400);
      this.store.log(t, t.status, t.result.summary); notify = true;
      if (t.savedOutcome) message = discussionReply(t, t.result);
    } else if (intent?.kind === 'shutdown' || afterCrash) {
      t.status = 'queued'; t.recovering = true; t.current = '已保存，重开后继续原任务';
    } else {
      t.status = 'blocked'; t.result = stoppedResult('执行意外停止。'); t.current = t.result.summary; notify = true;
    }
    t.savedOutcome = null; t.intent = null;
    if (t.targetEpoch && !t.targetStopPending && !t.lease) t.targetReleasePending = true;
    return { task:t, notice:notify, message };
  },

  queuedCancellations(root) {
    const changes = [];
    const visited = new Set([root.id]);
    const details = `从上游任务「${taskLabel(root)}」(${root.id}) 级联取消排队任务。`;
    for (const id of visited) {
      for (const task of this.store.dependents(id, root.origin)) {
        if (visited.has(task.id)) continue;
        visited.add(task.id);
        if (task.status !== 'queued') continue;
        changes.push(this.settlement({ ...taskDraft(task), delegateOrigin:null, awaitingDelegate:false,
          intent:{ kind:'cancel', details } }, false));
      }
    }
    return changes;
  },

  async control(a) {
    const caller = owner(a);
    if (a.items !== undefined) return this.acceptItems(a, caller);
    return this.controlTask(a, caller);
  },

  async acceptItems(a, caller) {
    if (a.action !== 'accept' || a.include?.length || Object.keys(a).some(key => !batchFields.has(key) && a[key] !== undefined))
      throw Error('批量验收须在 items 内逐笔填写任务 ID、当前事件和核对依据。');
    const { items } = a;
    if (!Array.isArray(items) || !items.length || items.length > 10 || items.some(item =>
      !item || typeof item.id !== 'string' || !acceptanceId.test(item.id) ||
      typeof item.expectedNotice !== 'string' || !acceptanceId.test(item.expectedNotice) ||
      typeof item.note !== 'string' || !item.note.trim() || item.note.length > 3500 ||
      (item.mergeStrategy !== undefined && !['merge','skip'].includes(item.mergeStrategy)) ||
      Object.keys(item).some(key => !acceptanceFields.has(key))) ||
      new Set(items.map(item => item.id)).size !== items.length)
      throw Error('items 需要 1 至 10 笔不同任务，每笔须带当前事件及实际核对依据。');
    const tasks = [];
    for (const item of items) {
      const { id } = item;
      try {
        if (this.closing) throw Error('Relay 后台正在关闭，进度已保存。');
        const merge = this.store.tasks.get(id)?.worktree && item.mergeStrategy !== 'skip';
        const receipt = await this.controlTask({ ...item, action:'accept', include:[],
          ...(merge ? { waitForMerge:false } : {}) }, caller);
        const { status, noticeId, mergeStatus, mergeError, worktreeAcceptance } = receipt;
        tasks.push({ id, status, noticeId, ...(mergeStatus ? { mergeStatus } : {}),
          ...(mergeError ? { mergeError } : {}), ...(worktreeAcceptance ? { worktreeAcceptance } : {}) });
      } catch (error) {
        tasks.push({ id, error:error.message, ...(error.details ? { details:error.details } : {}) });
      }
    }
    return { tasks };
  },

  async controlTask(a, caller) {
    if (a.id && a.id === this.cleanupId && this.cleanupJob) {
      await this.cleanupJob;
      if (this.closing) throw Error('后台正在关闭，请稍后重试。');
    }
    let t = this.store.tasks.get(a.id);
    if (!t) throw Error('当前会话没有这项派单。');
    const main = t.origin === caller;
    const discussion = t.kind === 'discussion';
    if (discussion && !main && ['accept', 'cancel'].includes(a.action))
      throw Error('只有主对话可以验收或取消讨论。请先调用 handover 交还主对话。');
    if (a.action !== 'claim' && !main && t.delegateOrigin !== caller) throw Error('当前会话没有这项派单。');
    if ((a.action === 'claim' || a.action === 'handover') && !discussion) throw Error('只有讨论任务支持认领和交接。');
    if (!main && !['claim', 'handover', 'resume'].includes(a.action)) throw Error('此操作仅限主对话。');
    if (a.delegate !== undefined && (a.delegate !== 'subagent' || !main || !discussion || a.action !== 'resume'))
      throw Error('delegate: subagent 仅用于主对话重新委托讨论续跑。');
    if (main && t.reviewRequired && t.status === 'review' && ['accept', 'resume'].includes(a.action) && t.reviewedRunKey !== t.runKey)
      throw Error('请先用 relay_inspect(id, review: true) 开始本轮主对话审核。');
    const noteLimit = controlNoteLimit(t.kind, a.action);
    if (a.note?.length > noteLimit) throw Error('本次操作的 note 最多 ' + noteLimit + ' 字符。');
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
      if (this.closing) throw Error('Relay 后台正在关闭，进度已保存。');
      t = this.store.tasks.get(a.id);
      if (!t || t.origin !== origin) throw Error('任务归属已变更，请重新检查任务。');
      if (terminal.has(t.status)) throw Error('讨论已结束，无法认领。');
      if (this.store.taskVersion(a.id) !== version && !(t.delegateOrigin === caller && t.runKey === runKey))
        throw Error('讨论在认领期间已变更，请重新检查任务。');
    }
    if (a.expectedNotice && a.expectedNotice !== t.noticeId) throw Error('这条通知已过期，请检查任务的最新状态。');
    if (t.recoveryWorktree) {
      if (this.retireRestoredAcceptance(t)) return this.controlTask(a, caller);
      if (a.action === 'accept' && t.status !== 'done' && a.mergeStrategy !== 'skip') assertMergeSource(t);
    }
    if (this.acceptances.has(t.id)) {
      // The merge can already be durable while cleanup and the lease release are still in flight.
      if (a.action === 'accept' && (t.status === 'done' || a.mergeStrategy !== 'skip' && a.expectedNotice === t.noticeId))
        return this.acceptanceResult(t, a);
      throw Error('这项工作树验收正在进行，请用 relay_inspect 查看操作状态。');
    }
    if (t.worktreeAcceptance?.releasePending) {
      // A failed IPC reply can leave a retained lease even after the Git result was committed.
      await this.releaseAcceptanceTarget(t);
      return this.controlTask(a, caller);
    }
    if (t.worktreeAcceptance?.status === 'running') {
      if (a.action !== 'accept' || a.mergeStrategy === 'skip' || a.expectedNotice !== t.noticeId)
        throw Error('上次工作树验收需要恢复，请使用原事件重新提交验收。');
      return this.acceptanceResult(this.newAcceptanceAttempt(t, t.worktreeAcceptance.note), a);
    }
    const live = t, run = this.runs.get(t.id);
    t = taskDraft(live);
    if (a.action === 'claim') {
      if (terminal.has(t.status)) throw Error('讨论已结束，无法认领。');
      if (t.delegateOrigin === caller) return this.controlResult(t, a);
      claimDiscussion(this, t, a, caller);
    } else if (a.action === 'handover') {
      handoverDiscussion(this, t, a, caller, main);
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
      if (t.reconciliation && a.resumeIntent === 'followup' && t.noticeId && a.expectedNotice !== t.noticeId)
        throw Error('写入效果待核对。用 recover 核对原轮次，或带当前 expectedNotice、followup 和已核实的剩余步骤继续。');
      if (t.reconciliation && !a.resumeIntent) a = { ...a, resumeIntent:'recover' };
      if (a.resumeIntent === 'recover' && !a.note?.trim()) a = { ...a, note:'仅核对中断的原轮次。' };
      if (!(['host', 'blocked', 'waiting_user', 'review'].includes(t.status) || reopening && t.threadId) || !a.note?.trim())
        throw Error('继续任务需要原任务和具体的新线索或用户答复。');
      const previousResult = this.store.readResult(t);
      const interrupted = needsReconciliation(t, previousResult);
      if (a.resumeIntent === 'recover' && ['done', 'review'].includes(t.status) && !interrupted)
        return this.controlResult(t, a);
      if (a.replyRoute) {
        if (main) t.replyRoute ??= a.replyRoute;
        else t.delegateReplyRoute ??= a.replyRoute;
      }
      const reconciling = interrupted || a.resumeIntent === 'recover';
      if (reconciling && !t.threadId) throw Error('原任务还没有可核对的 Codex 会话。');
      // An existing native thread already contains its original task.
      const prompt = (t.threadId ? '' : this.store.readGoal(t) + '\n\n') + (discussion ? '追问：' : '继续指令：') + a.note;
      const handedBack = ['host', 'waiting_user'].includes(t.status) ||
        previousResult?.summary?.startsWith('Codex 正在等待处理 ');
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
      const profile = discussion ? discussionProfile(a, t.resumePlan?.profile ?? t) : codingProfile(a.difficulty, a.effort, t, a.model);
      if (discussion && main) { t.delegateOrigin = null; t.awaitingDelegate = a.delegate === 'subagent'; }
      if (!t.modelUsage && (t.turns || t.durationMs)) this.store.modelBucket(t);
      // Old checkpoints lack the model needed to attribute resumed usage replays.
      if (t.threadUsage && !t.threadUsage.model) t.threadUsage = { ...t.threadUsage, model:t.model };
      t.initialModel ??= t.model;
      t.initialEffort ??= t.effort;
      // A recovered answer still belongs to the original discussion round.
      if (!discussion || !reconciling) Object.assign(t, profile);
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
      const question = discussion && followup ? { key:nextKey + '/question', speaker:discussionHost(t),
        actor:main ? 'main' : 'subagent', text:a.note } : null;
      if (reconciling) {
        if (t.resumePlan?.kind !== 'followup')
          t.resumePlan = followup ? { kind:'followup', runKey:nextKey, prompt, question } : { kind:'recover' };
        if (discussion && followup) t.resumePlan = { ...t.resumePlan, profile };
        t.turnPending = true;
      } else {
        t.prompt = prompt; t.turnIntent = 'followup';
        t.runKey = nextKey; t.turnId = null;
      }
      t.intent = null; t.recovering = reconciling; t.status = 'queued'; t.current = '等待继续执行';
      delete t.acceptanceNote;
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
        return this.acceptanceResult(accepting, a);
      }
      const accepted = { ...t, events: [...t.events] };
      if (discussion) { accepted.delegateOrigin = null; accepted.awaitingDelegate = false; }
      if (accepted.worktree) Object.assign(accepted, { mergeStatus:'skipped', mergeError:null, conflicts:[] });
      if (accepted.targetEpoch) accepted.targetReleasePending = true;
      accepted.status = 'done'; accepted.acceptanceNote = a.note; accepted.current = clip(a.note); accepted.lease = false;
      this.store.log(accepted, 'accepted', accepted.current);
      this.store.persist(accepted, false, discussion ? { key:t.runKey+'/conclusion', speaker:discussionHost(t), actor:'main', text:a.note } : null);
      if (accepted.targetReleasePending) void this.releaseTarget(accepted);
      this.schedule();
    } else throw Error('未知操作。');
    return this.controlResult(live, a);
  },
};
