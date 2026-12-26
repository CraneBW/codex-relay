import { actionableNotice, clearHandoff, clip, noticeRecipient, noticeReplyRoute } from './store.mjs';
import { executionLocation } from './execution.mjs';
import { checkContext } from './context.mjs';
import { routeUnavailable, sendNotice } from './notice-transport.mjs';
import { hostGuide } from './prompt-scope.mjs';
import { scheduledNotice } from './store-schema.mjs';
import { astraSpeaker } from './discussion.mjs';
import { controlNoteLimit } from './task-contract.mjs';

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

function noticeText(task, notice, grouped = false) {
  const review = notice.status === 'review';
  const discussion = task.kind === 'discussion';
  const delegated = !!task.delegateOrigin;
  const speaker = discussion ? astraSpeaker(task) : 'Codex';
  const subject = speaker + (review ? discussion ? ' 已回应' : ' 已交付' : ' 遇到阻塞');
  const action = review && !delegated ? 'review' : 'acknowledge';
  const inspect = grouped ? action : `relay_inspect(${action}: true)`;
  return [subject + ' · ' + inspect, 'id ' + task.id + ' · expectedNotice ' + notice.id,
    '读完本轮全文再总结、交接或验收。预览按 result.readFull 补读，读不全就保留待验收状态。',
    !discussion && task.mode === 'write' && '核对补丁及增量，按 diffReplyKey 分页。旧补丁截断时回到执行目录核查。',
    task.channel && !delegated && '工作通信记录用 relay_inspect 单独传 id、messagesAfter=0，按 nextAfter 续读，消息只供核对。',
    task.filesKey && '按 readFiles 补读完整的改动文件清单。',
    !grouped && '单笔追问和验收 note 最多 ' + controlNoteLimit(task.kind, 'accept') + ' 个 UTF-16 单元。',
    task.reconciliation && '写入效果待核对。先查原轮次、进程、目录和外部结果。resumeIntent=recover 仅核对，确认后带当前 expectedNotice 用 followup 仅补剩余步骤。',
    task.handoffStartedAt && '接续已有核对进度。',
    !grouped && delegated && '核对后 resume 或 handover。',
    !grouped && review && !delegated && '核对后用 relay_control(accept) 记录依据，仅 done 算完成。补充要求用 resume 和非空 note，resumeIntent 选 followup。',
    task.host && '执行位置 ' + executionLocation(task)].filter(Boolean).join('\n');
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
    delay = Math.min(delay, 2147483647);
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
    const candidates = (this.dueNotices ??= db.prepare(`SELECT * FROM notices WHERE ${scheduledNotice} AND retry_at<=?
      ORDER BY delivered,rowid`)).all(timestamp);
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
    if (this.inFlight.size < maxConcurrent) {
      // Only materialize due events. Peek at the index for the next retry/reminder.
      const next = (this.nextNotice ??= db.prepare(`SELECT retry_at FROM notices
        WHERE ${scheduledNotice} AND retry_at>? ORDER BY retry_at LIMIT 1`)).get(timestamp);
      earliest = Math.min(earliest, next?.retry_at ?? Infinity);
      if (earliest < Infinity) this.queueFlush(Math.max(1, earliest - Date.now()));
    }
  }

  // A reconnect only shortens backoff for this exact route, never for a
  // delivery error, a busy recipient, an unanswered question or a quota hold.
  routeReady(route) {
    if (this.closed || !route) return 0;
    for (const active of this.inFlight.values())
      if (active.route === route) active.reconnected = true;
    const now = Date.now();
    let count = 0;
    const lookup = this.store.db.prepare('SELECT * FROM notices WHERE id=?');
    for (const task of this.store.tasks.values()) {
      if (!task.noticeRouteWaiting || !actionableNotice(task) || noticeReplyRoute(task) !== route ||
          processing(task) || task.handoffState === 'waiting_user' || Date.parse(task.handoffQuotaUntil) > now) continue;
      const notice = lookup.get(task.noticeId);
      if (!notice || !current(task, notice) || notice.retry_at <= now ||
          (notice.delivered ? task.handoffState !== 'retry' : task.delivery !== 'retry')) continue;
      this.commit(task, notice.delivered ? { handoffReminderAt:timeText(now) } : {}, { retryAt:now });
      count++;
    }
    this.signal();
    return count;
  }

  async deliver(notices, target, signal, route) {
    const grouped = notices.length > 1;
    const messages = notices.map(notice => (notice.delivered !== 0 ? '待处理结果提醒\n' : '') +
      noticeText(this.store.tasks.get(notice.task_id), notice, grouped));
    const guide = grouped ? '一次调用 relay_inspect(items) 打开下列结果。每项填 id、expectedNotice、action。逐项核对后分别操作。批量验收每笔依据最多3500字符，长备注单独提交。逐项检查错误与合并进度，仅 done 算完成。\n' : '';
    const text = hostGuide('Codex 调度台 · 跳过过期或已处理事件。\n' + guide + '\n' + messages.join('\n\n'));
    let failure;
    try { await this.transport(route, target, text, signal, this.routeRequired); }
    catch (error) { failure = error; }
    if (this.closed || signal.aborted) return;
    for (const notice of notices) {
      const task = this.taskFor(notice, target, route);
      if (!task || task.handoffState === 'waiting_user' || notice.delivered === 0 && task.delivery === 'sent') continue;
      if (failure?.code === routeUnavailable) {
        // A new sender can bind while the previous connection is failing.
        const reconnected = [...this.inFlight.values()].some(a => a.notices === notices && a.reconnected);
        this.waitForRoute(task, notice, failure.message, reconnected);
        continue;
      }
      if (notice.delivered !== 0) {
        if (!processing(task) && !(Date.parse(task.handoffReminderAt) > Date.now())) this.recordReminder(task, failure);
      } else this.recordDelivery(task, notice, failure);
    }
  }

  waitForRoute(task, notice, reason, reconnected = false) {
    const retryAt = Math.max(Date.parse(task.handoffQuotaUntil) || 0, Date.now() + (reconnected ? 0 : routeRetryMs));
    const fields = notice.delivered === 0 ? { delivery:'retry', deliveryError:reason, noticeRouteWaiting:true } :
      { handoffState:'retry', handoffError:reason, handoffReminderAt:timeText(retryAt), noticeRouteWaiting:true };
    // Waiting for the correct backend is distinct from a failed delivery attempt.
    this.commit(task, fields, { retryAt });
  }

  // A regular macOS launch has no shared App Server. Supply receipts to the
  // originating thread's own hooks, even after the application was closed.
  desktopInbox(args) {
    if (!args.origin || !args.replyRoute?.startsWith('c-') || !checkContext(args))
      throw Error('缺少 Codex 桌面对话上下文。');
    const messages = [];
    for (const task of this.store.conversationTasks(args.origin)) {
      if (args.id && task.id !== args.id || !actionableNotice(task) ||
          noticeRecipient(task) !== args.origin || noticeReplyRoute(task) !== args.replyRoute ||
          processing(task) || task.handoffState === 'waiting_user' || task.delivery === 'sent') continue;
      const notice = this.store.db.prepare('SELECT * FROM notices WHERE id=?').get(task.noticeId);
      if (!notice || !current(task, notice)) continue;
      messages.push(noticeText(task, notice));
      this.recordDelivery(task, notice);
      if (messages.length === maxNoticesPerMessage) break;
    }
    return messages.length ? { context:hostGuide(messages.join('\n\n')) } : {};
  }

  recordDelivery(task, notice, failure) {
    const delegated = !!task.delegateOrigin;
    if (!failure) {
      const sentAt = Date.now();
      const started = processing(task);
      const interrupted = !!task.handoffStartedAt && task.handoffState === 'retry';
      const retryAt = started ? Date.parse(task.handoffDeadlineAt) :
        interrupted ? Date.parse(task.handoffReminderAt) : sentAt + this.delayReminder(0);
      this.commit(task, { delivery:'sent', deliveryError:'', noticeRouteWaiting:false, handoffSentAt:timeText(sentAt),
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
        this.commit(task, { delivery: 'retry', deliveryError, noticeRouteWaiting:false }, { delivered: 0, attempts, retryAt });
      }
    }
  }

  recordReminder(task, failure) {
    const at = Date.now();
    const count = (task.handoffReminders ?? 0) + 1;
    const retryAt = at + this.delayReminder(count);
    const fields = { handoffState:'retry', handoffReminders:count, handoffReminderAt:timeText(retryAt), noticeRouteWaiting:false };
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
    return { reason:hostGuide('Codex 调度台 · 继续处理当前事件。\n\n' +
      pending.map(task => noticeText(task, { id:task.noticeId, status:task.status })).join('\n\n')) };
  }

  fail(task, attempts, deliveryError) {
    // The outbox uses 0 for pending, 1 for sent and 2 for permanent failure.
    const retryAt = Date.parse(task.handoffDeadlineAt || task.handoffReminderAt) || 0;
    this.commit(task, { delivery: 'failed', deliveryError, noticeRouteWaiting:false }, { delivered: 2, attempts, retryAt },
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
