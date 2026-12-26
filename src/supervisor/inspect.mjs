import { actionableNotice, noticeRecipient, noticeReplyRoute } from '../store.mjs';
import { readReviewPrompt } from '../review.mjs';
import { handoffDeadline } from '../notices.mjs';
import { isDshReplyRoute } from '../reply-route.mjs';
import { messages } from '../peers.mjs';
import { owner } from './task.mjs';

export const inspection = {
  inspect(a) {
    const caller = owner(a);
    if (a.reference !== undefined) {
      const ref = a.reference;
      if (process.env.CODEX_RELAY_TERMINAL !== '1' || typeof ref !== 'string' ||
          !/^(@.{1,140}|[0-9a-f-]{8,36})$/iu.test(ref)) throw Error('请用任务 ID、至少 8 位前缀或 @重试键。');
      const matches = this.store.conversationTasks(caller).filter(t => t.origin === caller &&
        (ref[0] === '@' ? t.requestKey === ref.slice(1) : t.id.startsWith(ref.toLowerCase())));
      if (matches.length !== 1) throw Error(matches.length ? '任务前缀不唯一，请提供完整 ID。' : '本目录和会话内没有匹配的任务。');
      return { id:matches[0].id };
    }
    if (a.messagesAfter !== undefined) {
      if (!a.id || ['filesOffset','filesKey','replyOffset','replyKey','review','acknowledge','waitForUser','items','offset']
          .some(k => a[k] !== undefined)) throw Error('请单独提供 id 和 messagesAfter 读取通信记录。');
      const { task } = this.prepareInspection(a,caller);
      if (task.origin !== caller) throw Error('仅派单方能读取工作通信记录。');
      return messages(this.store,task,a.messagesAfter,true);
    }
    if (a.filesOffset !== undefined || a.filesKey !== undefined) {
      if (!a.id || !a.filesKey || !Number.isSafeInteger(a.filesOffset) || a.filesOffset < 0 ||
          a.replyOffset !== undefined || a.replyKey !== undefined || a.review || a.acknowledge ||
          a.waitForUser !== undefined || a.items || a.offset !== undefined)
        throw Error('请单独提供 id、filesKey 和 filesOffset 读取变更文件，首次从 0 开始。');
      const { task } = this.prepareInspection(a, caller);
      return this.store.fileLists.read(task, a.filesKey, a.filesOffset);
    }
    if (a.replyOffset !== undefined || a.replyKey !== undefined) {
      if (!a.id || !Number.isSafeInteger(a.replyOffset) || a.replyOffset < 0 ||
          a.review || a.acknowledge || a.waitForUser !== undefined || a.items)
        throw Error('分段读取请单独提供 id 和 replyOffset，首次从 0 开始。');
      const { task } = this.prepareInspection(a, caller);
      return this.store.replyPage(task, a.replyKey, a.replyOffset);
    }
    if (a.items !== undefined) {
      if (a.id || a.review !== undefined || a.acknowledge !== undefined || a.expectedNotice !== undefined ||
          a.waitForUser !== undefined || a.offset !== undefined)
        throw Error('批量处理请在 items 内逐笔填写 ID、事件和操作。');
      if (!Array.isArray(a.items) || !a.items.length || a.items.length > 10 ||
          a.items.some(item => !item?.id || !item.expectedNotice || !['review','acknowledge'].includes(item.action)) ||
          new Set(a.items.map(item => item.id)).size !== a.items.length)
        throw Error('items 需要 1 至 10 笔不同任务，每笔须带当前通知事件和处理操作。');
      let cachedGuide, reviewPrompt;
      const loadGuide = () => cachedGuide ??= readReviewPrompt();
      const rows = a.items.map(({ id, expectedNotice, action }) => {
        try {
          return { id, prepared:this.prepareInspection({ ...a, id, expectedNotice, [action]:true }, caller, loadGuide) };
        } catch (error) {
          return { id, error:error.message };
        }
      });
      const writes = rows.filter(row => row.prepared?.change);
      try {
        const committed = this.store.persistAll(writes.map(({ prepared }) => prepared.change));
        committed.forEach((task, index) => { writes[index].prepared.task = task; });
      } catch (error) {
        if (!Number.isInteger(error.errcode)) throw error;
        // A rolled-back SQLite write must not prevent a healthy member from opening.
        for (const row of writes) {
          try { [row.prepared.task] = this.store.persistAll([row.prepared.change]); }
          catch (failure) { row.error = failure.message; }
        }
      }
      const tasks = rows.map(({ id, prepared, error }) => {
        if (error !== undefined) return { id, error };
        try {
          const { reviewPrompt:guide, ...task } = this.inspectionResult(prepared);
          if (guide) reviewPrompt = guide;
          return { id, task };
        } catch (failure) {
          return { id, error:failure.message };
        }
      });
      return { tasks, ...(reviewPrompt ? { reviewPrompt } : {}) };
    }
    if (a.waitForUser !== undefined && (!a.review || !a.expectedNotice || !a.id || typeof a.waitForUser !== 'boolean'))
      throw Error('设置人工验收等待时须提供任务 ID、review: true 和当前 expectedNotice。');
    if (a.id) {
      const prepared = this.prepareInspection(a, caller);
      if (prepared.change) [prepared.task] = this.store.persistAll([prepared.change]);
      return this.inspectionResult(prepared);
    }
    if (a.review || a.acknowledge) throw Error('开始处理需要指定单个任务 ID。');
    const all = this.store.conversationTasks(caller);
    const offset = a.offset || 0;
    return { total:all.length, offset, tasks:all.slice(offset,offset+40).map(t => this.store.view(t)) };
  },

  prepareInspection(a, caller, loadGuide = readReviewPrompt) {
    const t = this.store.tasks.get(a.id);
    if (!t || t.origin !== caller && t.delegateOrigin !== caller) throw Error(isDshReplyRoute(a.replyRoute)
      ? '当前 DSH 对话没有这项派单。要接手旧对话的任务，请明确要求查看之前派出的任务。'
      : '当前会话没有这项派单。');
    if (a.expectedNotice && a.expectedNotice !== t.noticeId) throw Error('这条通知已过期，请检查任务的最新状态。');
    if (a.review) {
      const discussion = t.kind === 'discussion';
      if (caller !== t.origin || t.status !== 'review' || t.delegateOrigin || t.awaitingDelegate)
        throw Error(discussion ? '讨论完成并交回控制权后，由发起派单的主对话开始审核。' : '任务交付后，由当前负责的对话开始验收。');
      if (!discussion && (!t.noticeId || a.expectedNotice !== t.noticeId))
        throw Error('开始验收时请提供这笔任务的当前事件 ID。');
      const reviewPrompt = discussion ? loadGuide() : null;
      const fields = discussion ? { reviewedRunKey:t.runKey } : { reviewedNoticeId:t.noticeId };
      return { task:t, args:a, change:this.prepareHandoff(t, caller, a, fields), reviewPrompt };
    }
    if (a.acknowledge) {
      if (!actionableNotice(t) || !a.expectedNotice) throw Error('开始处理时请提供这笔任务的当前事件 ID。');
      if (noticeRecipient(t) !== caller) throw Error('这条通知应由当前负责的对话处理。');
      if (t.status === 'review' && !t.delegateOrigin) throw Error('主对话请使用 review: true 开始审核或验收。');
      return { task:t, args:a, change:this.prepareHandoff(t, caller, a) };
    }
    return { task:t, args:a };
  },

  inspectionResult({ task, args, reviewPrompt }) {
    const result = this.store.view(task, true, args);
    return reviewPrompt ? { ...result, reviewPrompt } : result;
  },

  prepareHandoff(task, caller, { waitForUser, replyRoute, expectedNotice }, fields = {}) {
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
          task.handoffNoticeId === task.noticeId && Object.entries(fields).every(([key, value]) => task[key] === value)) return null;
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
      // A CLI caller pulls this event directly. There is no external chat destination.
      if (process.env.CODEX_RELAY_TERMINAL === '1') {
        next.delivery = 'sent';
        return { task:next, noticeState:{delivered:1,retryAt:0} };
      }
      // An early manual review still allows the pending first delivery to finish.
      if (waiting || task.handoffState === 'waiting_user' || task.delivery === 'sent' || task.delivery === 'failed')
        state = { retryAt:!waiting && ['sent', 'failed'].includes(task.delivery) ? deadline : 0 };
      else if (routeChanged) state = { retryAt:0 };
    }
    return { task:next, noticeState:state };
  },
};
