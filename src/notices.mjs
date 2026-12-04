import { actionableNotice, clearHandoff, clip, noticeRecipient, noticeReplyRoute } from './store.mjs';
import { executionLocation } from './execution.mjs';
import { checkContext } from './context.mjs';
import { routeUnavailable, sendNotice } from './notice-transport.mjs';

const current = (task, notice) => task?.noticeId === notice.id && task.status === notice.status;
const maxConcurrent = 4;
const maxPerConversation = 2;
const maxNoticesPerMessage = 10;
const batchWindowMs = 100;
const reminderDelays = [45000, 300000, 10800000, 28800000];
const lastReminderGrace = 120000;
const legacyWindow = 24 * 3600000;
const quotaWindow = 90000;
const quotaResetBuffer = 2000;
const routeRetryMs = 30000;

const positiveInteger = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
const timeText = ms => new Date(ms).toISOString();
const legacyReceipt = task => task.handoffState === 'started' || !!task.reviewedNoticeId && task.reviewedNoticeId === task.noticeId ||
  task.kind === 'discussion' && task.status === 'review' && !task.delegateOrigin &&
  !!task.runKey && task.reviewedRunKey === task.runKey;
const processing = task => task.handoffState === 'started' && task.handoffNoticeId === task.noticeId &&
  task.handoffSession === noticeRecipient(task);
export function handoffDeadline(progress) {
  const leaseMs = positiveInteger(process.env.CODEX_RELAY_HANDOFF_LEASE_MS);
  return progress + (leaseMs && leaseMs <= 2147483647 ? leaseMs : 15 * 60000);
}

function noticeText(task, notice) {
  const review = notice.status === 'review';
  const discussion = task.kind === 'discussion';
  const delegated = !!task.delegateOrigin;
  const speaker = discussion ? 'Astra Max' : 'Codex';
  const subject = delegated ? (review ? 'Astra Max 已回应。' : 'Astra Max 遇到阻塞。') +
    '请子代理核对并用 resume 继续，或调用 handover 交还主对话。'
    : !review ? speaker + ' 遇到阻塞，请接手。'
    : discussion ? 'Astra Max 已回应，请主对话核对、追问或独立定论。' : 'Codex 已交付，请验收。';
  const inspect = review && !delegated
    ? '调用 relay_inspect，传入任务 id、review: true 和本条 expectedNotice，开始核对本轮结果。'
    : '调用 relay_inspect，传入任务 id、acknowledge: true 和本条 expectedNotice，开始核对任务与证据。';
  return [subject, '任务 ' + task.id, '事件 ' + notice.id,
    task.handoffStartedAt && '本轮结果已打开，请接续已有核对进度。',
    task.host && '执行位置 ' + executionLocation(task), inspect].filter(Boolean).join('\n');
}

export class Notices {
  constructor(store, { routeRequired = false, transport = sendNotice } = {}) {
    this.store = store; this.closed = false;
    this.routeRequired = routeRequired;
    this.transport = transport;
    this.inFlight = new Map();
    this.maxAttempts = positiveInteger(process.env.CODEX_RELAY_NOTICE_MAX_ATTEMPTS) ?? 12;
    this.reminderMs = positiveInteger(process.env.CODEX_RELAY_HANDOFF_REMINDER_MS);
    this.maxReminders = positiveInteger(process.env.CODEX_RELAY_HANDOFF_MAX_REMINDERS) ?? reminderDelays.length;
    this.signal = () => this.queueFlush(0);
    store.changes.on('notice', this.signal);
  }

  queueFlush(delay) {
    if (this.closed) return;
    const at = Date.now() + delay;
    if (this.timer && this.flushAt <= at) return;
    clearTimeout(this.timer);
    this.flushAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try { this.flush(); } catch (error) { this.retryFlush(error); }
    }, delay);
  }

  retryFlush(error) {
    if (this.closed) return;
    console.error('通知队列写入或读取失败', error);
    this.queueFlush(1000);
  }

  taskFor(notice, target, route) {
    const task = this.store.tasks.get(notice.task_id);
    return current(task, notice) && noticeRecipient(task) === target && noticeReplyRoute(task) === route ? task : null;
  }

  delayReminder(count) {
    return this.reminderMs ?? (count >= this.maxReminders ? lastReminderGrace :
      reminderDelays[Math.min(count, reminderDelays.length - 1)]);
  }

  recover() {
    const at = Date.now();
    for (const notice of this.store.db.prepare('SELECT * FROM notices WHERE delivered=0 OR retry_at=0').all()) {
      const task = this.store.tasks.get(notice.task_id);
      if (!actionableNotice(task) || !current(task, notice) || task.handoffState && task.handoffState !== 'started') continue;
      if (legacyReceipt(task)) {
        if (notice.delivered === 0 && processing(task)) continue;
        const progress = Date.parse(task.handoffProgressAt || task.handoffStartedAt || task.updated) || at;
        const deadline = Date.parse(task.handoffDeadlineAt) || handoffDeadline(progress);
        this.commit(task, { handoffState:'started', handoffSession:noticeRecipient(task), handoffNoticeId:notice.id,
          handoffStartedAt:task.handoffStartedAt || timeText(progress), handoffProgressAt:timeText(progress),
          handoffDeadlineAt:timeText(deadline) }, notice.delivered === 0 ? null : { retryAt:deadline });
      } else if (notice.delivered !== 1) continue;
      else if (at - Date.parse(task.updated) <= legacyWindow) {
        const retryAt = at + this.delayReminder(0);
        this.commit(task, { handoffState:'awaiting', handoffReminderAt:timeText(retryAt) }, { retryAt });
      } else this.commit(task, { handoffState:'unacknowledged' }, { retryAt:0 });
    }
  }

  flush() {
    if (this.closed) return;
    const activeByTarget = new Map();
    for (const { target, route, notices, controller } of this.inFlight.values()) {
      // Ownership or state changed while the helper was running. Current rows can be retried.
      if (notices.some(notice => {
        const task = this.taskFor(notice, target, route);
        return !task || task.handoffState === 'waiting_user' || notice.delivered !== 0 &&
          (processing(task) || Date.parse(task.handoffReminderAt) > Date.now());
      })) controller.abort();
      activeByTarget.set(target, (activeByTarget.get(target) ?? 0) + 1);
    }
    const available = maxConcurrent - this.inFlight.size;
    if (!available) return;
    const db = this.store.db;
    const timestamp = Date.now();
    const batches = new Map();
    let earliest = Infinity;
    const candidates = db.prepare(`SELECT rowid,* FROM notices WHERE delivered=0
      UNION ALL SELECT rowid,* FROM notices WHERE delivered IN (1,2) AND retry_at>0 ORDER BY delivered,rowid`).all();
    for (const notice of candidates) {
      const task = this.store.tasks.get(notice.task_id);
      if (!current(task, notice)) {
        db.prepare('DELETE FROM notices WHERE id=?').run(notice.id);
        continue;
      }
      if (task.handoffState === 'waiting_user') continue;
      const reminder = notice.delivered !== 0;
      const target = noticeRecipient(task);
      const route = noticeReplyRoute(task);
      if ((activeByTarget.get(target) ?? 0) >= maxPerConversation) continue;
      const key = JSON.stringify(task.notifyGroup
        ? [route, target, task.originalOrigin ?? task.origin, task.notifyGroup]
        : [route, target, notice.id]);
      if (this.inFlight.has(key)) continue;
      const batch = batches.get(key);
      if (batch?.notices.length >= maxNoticesPerMessage) continue;
      // Open a short collection window for the first eligible result of each explicit group.
      const collectUntil = !reminder && !batch && task.notifyGroup ? Date.parse(task.updated) + batchWindowMs : 0;
      const due = Math.max(notice.retry_at, collectUntil);
      if (due > timestamp) {
        earliest = Math.min(earliest, due);
        continue;
      }
      if (reminder && processing(task))
        this.interrupt(task, timestamp, '本轮处理期限已到，等待负责对话继续核对。');
      if (reminder && (task.handoffReminders ?? 0) >= this.maxReminders) {
        this.commit(task, { handoffState:'unacknowledged', handoffReminderAt:null }, { retryAt:0 },
          'handoff_unacknowledged', '提醒次数已用完，结果仍待处理。');
        continue;
      }
      if (!reminder && !task.delegateOrigin && notice.attempts >= this.maxAttempts) {
        this.fail(task, notice.attempts, task.deliveryError || '已达到通知投递次数上限');
        continue;
      }
      if (batch) batch.notices.push(notice);
      else batches.set(key, { key, target, route, notices: [notice] });
    }
    for (let slot = 0; slot < available; slot++) {
      let selected, fewest = maxPerConversation;
      for (const batch of batches.values()) {
        const active = activeByTarget.get(batch.target) ?? 0;
        if (active >= fewest) continue;
        selected = batch; fewest = active;
        if (!active) break;
      }
      if (!selected) break;
      const { key, target, route, notices } = selected;
      batches.delete(key);
      activeByTarget.set(target, fewest + 1);
      const controller = new AbortController();
      this.inFlight.set(key, { target, route, notices, controller });
      void this.deliver(notices, target, controller.signal, route).then(() => {
        this.inFlight.delete(key);
        this.signal();
      }, error => {
        this.inFlight.delete(key);
        this.retryFlush(error);
      });
    }
    if (earliest < Infinity && this.inFlight.size < maxConcurrent)
      this.queueFlush(Math.max(1, earliest - Date.now()));
  }

  async deliver(notices, target, signal, route) {
    const messages = notices.map(notice => (notice.delivered !== 0 ? '待处理结果提醒\n' : '') +
      noticeText(this.store.tasks.get(notice.task_id), notice));
    const text = messages.length === 1
      ? 'Codex 调度台 · ' + messages[0] + '\n如果事件已处理，直接结束本次通知。'
      : 'Codex 调度台 · ' + messages.length + ' 项任务有待处理结果。按任务 ID 和事件 ID 逐项核对。跳过过期或已处理项，继续处理其余任务。\n\n' +
        messages.map((message, index) => (index + 1) + '. ' + message).join('\n\n');
    let failure;
    try { await this.transport(route, target, text, signal, this.routeRequired); }
    catch (error) { failure = error; }
    if (this.closed || signal.aborted) return;
    for (const notice of notices) {
      const task = this.taskFor(notice, target, route);
      if (!task || task.handoffState === 'waiting_user') continue;
      if (failure?.code === routeUnavailable) {
        this.waitForRoute(task, notice, failure.message);
        continue;
      }
      if (notice.delivered !== 0) {
        if (!processing(task) && !(Date.parse(task.handoffReminderAt) > Date.now())) this.recordReminder(task, failure);
      } else this.recordDelivery(task, notice, failure);
    }
  }

  waitForRoute(task, notice, reason) {
    const retryAt = Date.now() + routeRetryMs;
    const fields = notice.delivered === 0 ? { delivery:'retry', deliveryError:reason } :
      { handoffState:'retry', handoffError:reason, handoffReminderAt:timeText(retryAt), noticeRouteWaiting:true };
    // Waiting for the correct backend is distinct from a failed delivery attempt.
    this.commit(task, fields, { retryAt });
  }

  recordDelivery(task, notice, failure) {
    const delegated = !!task.delegateOrigin;
    if (!failure) {
      const sentAt = Date.now();
      const started = processing(task);
      const interrupted = !!task.handoffStartedAt && task.handoffState === 'retry';
      const retryAt = started ? Date.parse(task.handoffDeadlineAt) :
        interrupted ? Date.parse(task.handoffReminderAt) : sentAt + this.delayReminder(0);
      this.commit(task, { delivery:'sent', deliveryError:'', handoffSentAt:timeText(sentAt),
        handoffState:started || interrupted ? task.handoffState : 'awaiting', handoffReminderAt:started ? null : timeText(retryAt) },
      { delivered:1, attempts:notice.attempts, retryAt });
    } else if (delegated && notice.attempts >= 1) {
      const next = { ...task };
      clearHandoff(next);
      this.commit(next, { delegateOrigin: null, awaitingDelegate: false }, { delivered: 0, attempts: 0, retryAt: 0 },
        'handover', '子代理通知失败，控制权已回退给主对话');
    } else {
      const attempts = notice.attempts + 1;
      const deliveryError = clip(failure.stderr || failure.code || failure.message, 450);
      if (!delegated && attempts >= this.maxAttempts) {
        this.fail(task, attempts, deliveryError);
      } else {
        const retryAt = Math.max(Date.parse(task.handoffQuotaUntil) || 0,
          Date.now() + Math.min(60000, 1000 * 2 ** Math.min(notice.attempts, 6)));
        this.commit(task, { delivery: 'retry', deliveryError }, { delivered: 0, attempts, retryAt });
      }
    }
  }

  recordReminder(task, failure) {
    const at = Date.now();
    const count = (task.handoffReminders ?? 0) + 1;
    const retryAt = at + this.delayReminder(count);
    const fields = { handoffState:'retry', handoffReminders:count, handoffReminderAt:timeText(retryAt) };
    if (failure) fields.handoffError = '补发通知失败：' + clip(failure.stderr || failure.code || failure.message, 300);
    else Object.assign(fields, { handoffSentAt:timeText(at), delivery:'sent', deliveryError:'',
      ...(task.noticeRouteWaiting ? { handoffError:'', noticeRouteWaiting:false } : {}) });
    this.commit(task, fields, { retryAt, ...(failure ? {} : { delivered:1 }) });
  }

  interrupt(task, retryAt, reason, quotaUntil = null) {
    return this.commit(task, { handoffState:'retry', handoffDeadlineAt:null, handoffReminderAt:timeText(retryAt),
      handoffQuotaUntil:quotaUntil, handoffError:reason }, { retryAt }, 'retry', reason);
  }

  onStop(args) {
    if (!args.origin || !Array.isArray(args.roots) || !checkContext(args)) throw Error('缺少可信的反重力对话上下文。');
    if (!['quota', 'idle', 'error'].includes(args.kind)) throw Error('未知的反重力交接事件。');
    const timestamp = Date.now();
    const backlog = [...this.store.tasks.values()].filter(task => actionableNotice(task) &&
      noticeRecipient(task) === args.origin && (!noticeReplyRoute(task) || noticeReplyRoute(task) === args.replyRoute) &&
      task.handoffState !== 'waiting_user');
    const { model, resetAt } = args.evidence ?? {};
    const label = typeof model === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(model) ? ` (${model})` : '';
    const quotaUntil = args.kind === 'quota' && Number.isSafeInteger(resetAt) && resetAt > timestamp &&
      resetAt - timestamp <= 7 * legacyWindow ? resetAt + quotaResetBuffer : 0;
    const reason = args.kind === 'quota' ? `反重力报告本对话模型配额已用尽${label}。` :
      args.kind === 'idle' ? '负责对话已空闲，本轮结果仍待处理。' : '负责对话因错误结束，本轮结果仍待处理。';
    for (const task of backlog) {
      if (processing(task)) {
        const retryAt = Math.max(quotaUntil, timestamp + this.delayReminder(0));
        this.interrupt(task, retryAt, reason, quotaUntil ? timeText(quotaUntil) : null);
      } else if (args.kind === 'quota') {
        const sinceSend = timestamp - Date.parse(task.handoffSentAt);
        const previousHold = Date.parse(task.handoffQuotaUntil) || 0;
        if (previousHold <= timestamp && (!(sinceSend >= 0 && sinceSend <= quotaWindow) || task.delivery !== 'sent')) continue;
        const heldUntil = Math.max(quotaUntil, previousHold);
        const retryAt = Math.max(heldUntil, Date.parse(task.handoffReminderAt) || 0);
        this.commit(task, { handoffError:reason, handoffQuotaUntil:heldUntil ? timeText(heldUntil) : null,
          handoffReminderAt:retryAt ? timeText(retryAt) : null }, { retryAt });
      }
    }
    if (args.kind !== 'idle') return {};
    const pending = backlog.filter(task => !task.handoffContinued && !(Date.parse(task.handoffQuotaUntil) > timestamp) &&
      (task.handoffError || task.delivery === 'failed' || task.handoffState === 'retry' ||
       task.handoffState === 'unacknowledged' || timestamp - Date.parse(task.handoffSentAt) >= 15000))
      .sort((a, b) => a.updated.localeCompare(b.updated)).slice(0, maxNoticesPerMessage);
    if (!pending.length) return {};
    for (const task of pending) this.commit(task, { handoffContinued:true }, null);
    return { reason:'本对话还有未处理的 Codex Relay 结果。逐项核对当前状态，跳过过期事件；按结果决定验收、续跑或处理阻塞。\n' +
      pending.map(task => noticeText(task, { id:task.noticeId, status:task.status })).join('\n\n') };
  }

  fail(task, attempts, deliveryError) {
    // The outbox uses 0 for pending, 1 for sent and 2 for permanent failure.
    const retryAt = Date.parse(task.handoffDeadlineAt || task.handoffReminderAt) || 0;
    this.commit(task, { delivery: 'failed', deliveryError }, { delivered: 2, attempts, retryAt },
      'delivery', `唤醒通知投递失败（已尝试 ${attempts} 次）：${deliveryError}`);
  }

  commit(task, fields, state, kind, message) {
    const next = { ...task, ...fields };
    if (kind) {
      next.events = [...task.events];
      this.store.log(next, kind, message);
    }
    return this.store.persist(next, false, null, state);
  }

  close() {
    this.closed = true; clearTimeout(this.timer);
    this.store.changes.off('notice', this.signal);
    for (const { controller } of this.inFlight.values()) controller.abort();
  }
}
