import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { active, terminal } from '../store.mjs';
import { delay } from './timeouts.mjs';
import { worktreeBlocked } from './worktree.mjs';

const runFile = promisify(execFile);
export async function birth(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    if (process.platform === 'darwin') {
      const { stdout:entry } = await runFile('/bin/ps', ['-p', String(pid), '-o', 'pgid=', '-o', 'lstart='], {
        encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC0' }, timeout: 1000,
      });
      const match = /^(\d+)\s+(.+)$/.exec(entry.trim());
      return match && Number(match[1]) === pid ? 'darwin:' + match[2] : null;
    }
    return readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1).split(' ')[19];
  }
  catch { return null; }
}

async function stopRecordedProcess({ pid, birth: recorded }) {
  if (!pid || !recorded || await birth(pid) !== recorded) return;
  // A PID may have been reused while the worker was down.
  try { process.kill(-pid, 'SIGTERM'); } catch { return; }
  await delay(200);
  if (await birth(pid) === recorded) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
}

export function hasRunMarker(turn, marker) {
  const text = turn.items?.find(item => item.type === 'userMessage')?.content?.find(part => part.type === 'text')?.text;
  return text === marker || text?.startsWith(marker + '\n');
}

async function findInTurnPages(rpc, task, matches, cursor, itemsView) {
  const seen = new Set();
  while (cursor && !task.intent) {
    if (seen.has(cursor)) throw Error('Codex 重复返回历史分页游标。');
    seen.add(cursor);
    const page = await rpc.request('thread/turns/list', { threadId:task.threadId, limit:itemsView === 'summary' ? 64 : 20,
      itemsView, sortDirection:'desc', cursor });
    const turn = page.data.find(matches);
    if (turn) return turn;
    cursor = page.nextCursor;
  }
}

async function recoverTurnItems(rpc, task, turn) {
  const items = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await rpc.request('thread/items/list', { threadId:task.threadId, turnId:turn.id, limit:100,
      sortDirection:'asc', deferOutput:{ commandExecution:true, mcpToolCall:true }, ...(cursor ? { cursor } : {}) });
    if (page.data.some(entry => entry.turnId !== turn.id || typeof entry.item?.type !== 'string'))
      throw Error('Codex 返回了不同轮次的执行记录。');
    for (const { item } of page.data) {
      if (['userMessage','agentMessage','commandExecution'].includes(item.type)) items.push(item);
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw Error('Codex 重复返回条目分页游标。');
    seen.add(cursor);
  } while (cursor && !task.intent);
  return { id:turn.id, status:turn.status, error:turn.error, items };
}

export async function findOriginalTurn(rpc, task, marker) {
  const matches = turn => turn.id === task.turnId || hasRunMarker(turn, marker);
  const latest = await rpc.request('thread/turns/list', { threadId:task.threadId, limit:1,
    itemsView:'full', sortDirection:'desc' });
  const turn = latest.data.find(matches);
  if (turn) return turn;
  if (!latest.nextCursor || task.intent) return;
  try {
    const summary = await findInTurnPages(rpc, task, matches, latest.nextCursor, 'summary');
    if (summary?.itemsView === 'full') return summary;
    if (summary && !task.intent) {
      const recovered = await recoverTurnItems(rpc, task, summary);
      if (recovered.items.length && matches(recovered)) return recovered;
    }
  } catch (error) {
    // Older app servers and thread stores can reject selective item paging.
    if (error.rpcCode !== -32601 && error.rpcCode !== -32602) throw error;
  }
  // Display summaries may omit the run marker. Verify against full history before treating the turn as missing.
  return findInTurnPages(rpc, task, matches, latest.nextCursor, 'full');
}

// Older local workers only recorded turnPending after receiving a completion (false).
export function needsReconciliation(task, result = task.result) {
  if (task.turnPending || task.resumePlan || task.targetStopPending && task.threadId) return true;
  return !task.turnIntent && !!task.threadId &&
    ['Codex 执行中断。', 'Codex 需要反重力处理。', 'Codex 需要发起方处理。', '执行意外停止。'].includes(result?.summary);
}

export const recovery = {
  async recover() {
    await Promise.all(this.store.schedulingTasks().filter(t => active.has(t.status)).map(stopRecordedProcess));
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
      if (t.targetActive) await this.confirmStop(t);
      else if (t.host && t.mode === 'write' && (t.turnPending || t.turnId) && !t.targetEpoch) this.legacyStopPending(t);
      await this.captureDelivery(t);
      this.settle(t, true);
    }
    this.schedule();
  },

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
  },
};
