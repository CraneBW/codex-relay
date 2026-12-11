import { Codex } from '../codex.mjs';
import { clip, now, taskLabel } from '../store.mjs';
import { inside } from '../paths.mjs';
import { executionLocation, stopTarget } from '../execution.mjs';
import { executionText } from '../prompt-scope.mjs';
import { stoppedResult } from './task.mjs';

const dependencyHeader = '\n\n已验收的上游产出。以下内容供本任务引用。\n';
const rowHeader = '\n\n已验收的上游产出。每行按列名排列，空文本表示缺项，数字引用本行对应列（从 1 开始）。\n';
const maxDependencyContext = 12000;

function encodeDependencyContext(sources) {
  const records = dependencyHeader + JSON.stringify(sources);
  const columns = [...new Set(sources.flatMap(Object.keys))];
  const rows = sources.map(source => {
    const first = new Map();
    return columns.map((key, column) => {
      const text = source[key] || '';
      if (!text) return '';
      if (first.has(text)) return first.get(text);
      first.set(text, column + 1);
      return text;
    });
  });
  const compact = rowHeader + JSON.stringify({ columns, rows });
  return compact.length < records.length ? compact : records;
}

export const scheduler = {
  controlResult(task, options) {
    const receipt = options?.include?.length === 0;
    const view = this.store.view(task, !!options && !receipt, options);
    if (receipt) Object.assign(view, { noticeId:task.noticeId, threadId:task.threadId });
    const retry = this.startRetries.get(task.id);
    if (task.status === 'queued' && retry) view.schedulingError = retry.message;
    return view;
  },

  wakeTargetQueue() {
    if (this.closing || this.targetWake) return;
    this.targetWake = setTimeout(() => {
      this.targetWake = null;
      for (const task of this.store.schedulingTasks()) if (task.targetReleasePending) void this.releaseTarget(task);
      this.schedule();
    }, 1500);
    this.targetWake.unref();
  },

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
  },

  legacyStopPending(t) {
    t.targetStopPending = true; t.lease = true; t.intent = null;
    t.savedOutcome = stoppedResult('旧版远端写任务需要核实停写。', '这轮执行早于目标写租约协议。', '目标机恢复连接后，再次接手或续跑以核对原轮次。');
  },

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
  },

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
  },

  schedule() {
    if (this.closing || this.runs.size >= this.store.maxConcurrent) return;
    const candidates = this.store.schedulingTasks();
    const owners = this.store.writeOwners(candidates);
    for (const t of candidates) {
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
  },

  dependencyContext(t) {
    if (!t.dependsOn?.length) return '';
    const sources = t.dependsOn.map(id => {
      const upstream = this.store.tasks.get(id);
      const result = this.store.readResult(upstream);
      const source = { 节点: clip(executionText(taskLabel(upstream)), 160), 结论: clip(executionText(result?.summary), 1200),
        证据: clip(executionText(result?.evidence), 1600), 验收结论: clip(executionText(upstream.current), 1000) };
      if (upstream.host) source.执行位置 = executionLocation(upstream);
      if (upstream.kind === 'discussion') {
        source.分歧与限制 = clip(executionText(result?.disagreement), 1000);
        source.子代理交接纪要 = clip(executionText(upstream.handoff?.note), 1000);
      }
      return Object.fromEntries(Object.entries(source).filter(([, value]) => value));
    });
    const encoded = encodeDependencyContext(sources);
    if (encoded.length <= maxDependencyContext) return encoded;
    // Find the longest common field limit that fits, after deduplication.
    const sized = limit => encodeDependencyContext(sources.map(source => Object.fromEntries(
      Object.entries(source).map(([key, value]) => [key, clip(value, limit)]))));
    let low = 0, high = 1600;
    while (low < high) {
      const limit = Math.ceil((low + high) / 2);
      if (sized(limit).length <= maxDependencyContext) low = limit;
      else high = limit - 1;
    }
    return sized(low);
  },
};
