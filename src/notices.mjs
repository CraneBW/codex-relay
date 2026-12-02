import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { clip } from './store.mjs';
import { executionLocation } from './execution.mjs';

const exec = promisify(execFile);
const targetOf = task => task.delegateOrigin || task.origin;
const current = (task, notice) => task?.noticeId === notice.id && task.status === notice.status;
const maxConcurrent = 4;
const maxPerConversation = 2;
const maxNoticesPerMessage = 10;
const batchWindowMs = 100;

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
    : '调用 relay_inspect 读取任务与证据。';
  return [subject, '任务 ' + task.id, '事件 ' + notice.id,
    task.host && '执行位置 ' + executionLocation(task), inspect].filter(Boolean).join('\n');
}

export class Notices {
  constructor(store) {
    this.store = store; this.closed = false;
    this.inFlight = new Map();
    const attempts = Number(process.env.CODEX_RELAY_NOTICE_MAX_ATTEMPTS);
    this.maxAttempts = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 12;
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

  taskFor(notice, target) {
    const task = this.store.tasks.get(notice.task_id);
    return current(task, notice) && targetOf(task) === target ? task : null;
  }

  flush() {
    if (this.closed) return;
    const activeByTarget = new Map();
    for (const { target, notices, controller } of this.inFlight.values()) {
      // Ownership or state changed while the helper was running. Current rows can be retried.
      if (notices.some(notice => !this.taskFor(notice, target))) controller.abort();
      activeByTarget.set(target, (activeByTarget.get(target) ?? 0) + 1);
    }
    const available = maxConcurrent - this.inFlight.size;
    if (!available) return;
    const db = this.store.db;
    const timestamp = Date.now();
    const batches = new Map();
    let earliest = Infinity;
    for (const notice of db.prepare('SELECT * FROM notices WHERE delivered=0 ORDER BY rowid').all()) {
      const task = this.store.tasks.get(notice.task_id);
      if (!current(task, notice)) {
        db.prepare('DELETE FROM notices WHERE id=?').run(notice.id);
        continue;
      }
      const target = targetOf(task);
      if ((activeByTarget.get(target) ?? 0) >= maxPerConversation) continue;
      const key = JSON.stringify(task.notifyGroup
        ? [target, task.originalOrigin ?? task.origin, task.notifyGroup]
        : [target, notice.id]);
      if (this.inFlight.has(key)) continue;
      const batch = batches.get(key);
      if (batch?.notices.length >= maxNoticesPerMessage) continue;
      // Open a short collection window for the first eligible result of each explicit group.
      const collectUntil = !batch && task.notifyGroup ? Date.parse(task.updated) + batchWindowMs : 0;
      const due = Math.max(notice.retry_at, collectUntil);
      if (due > timestamp) {
        earliest = Math.min(earliest, due);
        continue;
      }
      if (!task.delegateOrigin && notice.attempts >= this.maxAttempts) {
        this.fail(task, notice.attempts, task.deliveryError || '已达到通知投递次数上限');
        continue;
      }
      if (batch) batch.notices.push(notice);
      else batches.set(key, { key, target, notices: [notice] });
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
      const { key, target, notices } = selected;
      batches.delete(key);
      activeByTarget.set(target, fewest + 1);
      const controller = new AbortController();
      this.inFlight.set(key, { target, notices, controller });
      void this.deliver(notices, target, controller.signal).then(() => {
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

  async deliver(notices, target, signal) {
    const messages = notices.map(notice => noticeText(this.store.tasks.get(notice.task_id), notice));
    const text = messages.length === 1
      ? 'Codex 调度台 · ' + messages[0] + '如果事件已处理，直接结束本次通知。'
      : 'Codex 调度台 · ' + messages.length + ' 项任务有待处理结果。按任务 ID 和事件 ID 逐项核对。跳过过期或已处理项，继续处理其余任务。\n\n' +
        messages.map((message, index) => (index + 1) + '. ' + message).join('\n\n');
    let failure;
    try {
      const helper = process.env.CODEX_RELAY_AGENTAPI || 'agentapi';
      await exec(helper, ['send-message', target, text], { signal, timeout: 60000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    } catch (error) { failure = error; }
    if (this.closed || signal.aborted) return;
    for (const notice of notices) {
      const task = this.taskFor(notice, target);
      if (task) this.recordDelivery(task, notice, failure);
    }
  }

  recordDelivery(task, notice, failure) {
    const delegated = !!task.delegateOrigin;
    if (!failure) {
      this.commit(task, { delivery: 'sent', deliveryError: '' }, { delivered: 1, attempts: notice.attempts, retryAt: 0 });
    } else if (delegated && notice.attempts >= 1) {
      this.commit(task, { delegateOrigin: null, awaitingDelegate: false }, { delivered: 0, attempts: 0, retryAt: 0 },
        'handover', '子代理通知失败，控制权已回退给主对话');
    } else {
      const attempts = notice.attempts + 1;
      const deliveryError = clip(failure.stderr || failure.code || failure.message, 450);
      if (!delegated && attempts >= this.maxAttempts) {
        this.fail(task, attempts, deliveryError);
      } else {
        const retryAt = Date.now() + Math.min(60000, 1000 * 2 ** Math.min(notice.attempts, 6));
        this.commit(task, { delivery: 'retry', deliveryError }, { delivered: 0, attempts, retryAt });
      }
    }
  }

  fail(task, attempts, deliveryError) {
    // The outbox uses 0 for pending, 1 for sent and 2 for permanent failure.
    this.commit(task, { delivery: 'failed', deliveryError }, { delivered: 2, attempts, retryAt: 0 },
      'delivery', `唤醒通知投递失败（已尝试 ${attempts} 次）：${deliveryError}`);
  }

  commit(task, fields, state, kind, message) {
    const previous = {};
    for (const key of Object.keys(fields)) previous[key] = task[key];
    if (kind) {
      previous.events = task.events;
      task.events = [...task.events];
      this.store.log(task, kind, message);
    }
    Object.assign(task, fields);
    try { this.store.persist(task, false, null, state); }
    catch (error) { Object.assign(task, previous); throw error; }
  }

  close() {
    this.closed = true; clearTimeout(this.timer);
    this.store.changes.off('notice', this.signal);
    for (const { controller } of this.inFlight.values()) controller.abort();
  }
}
