import { active, clip, now } from '../store.mjs';
import { inside } from '../paths.mjs';
import { runWorktreeJob } from '../worktree-job.mjs';
import { assertMergeSource, removeWorktree } from '../worktrees.mjs';
import { releaseTarget, reserveTarget } from '../execution.mjs';
import { stoppedResult, taskDraft } from './task.mjs';

export const worktreeBlocked = error => stoppedResult('任务 Worktree 不可用。', error.message, '请从原入口核对并恢复任务 Worktree 后续跑。');

export const worktree = {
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
  },

  async captureDelivery(task) {
    if (!task.worktree || task.intent || task.savedOutcome?.outcome !== 'done') return;
    try {
      const result = await runWorktreeJob('capture', task);
      Object.assign(task, result.fields);
    } catch (error) {
      task.savedOutcome = stoppedResult('采集 Worktree Diff 失败。', error.message, '请检查任务 Worktree 后续跑。');
    }
  },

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
  },

  retireRestoredAcceptance(task) {
    const op = task.worktreeAcceptance;
    if (op?.status !== 'running' && !op?.releasePending) return false;
    // A backup copies the original worker's intent and operation ID, never its authority to replay or release it.
    const next = { ...task, worktreeAcceptance:{ ...op, status:'manual', releasePending:false },
      mergeStatus:'blocked', mergeError:'恢复副本需要人工核查并合入原仓库，再使用 skip 验收。' };
    delete next.reviewedNoticeId;
    this.store.persist(next);
    return true;
  },

  newAcceptanceAttempt(task, note) {
    assertMergeSource(task);
    const epoch = (task.worktreeEpoch ?? 0) + 1;
    const next = { ...task, worktreeEpoch:epoch, worktreeAcceptance:{
      id:task.noticeId, noticeId:task.noticeId, status:'running', epoch, releasePending:true, note,
    } };
    this.store.persist(next);
    return next;
  },

  async releaseAcceptanceTarget(task) {
    const op = task.worktreeAcceptance;
    if (task.recoveryWorktree || !op?.releasePending) return;
    await releaseTarget(task.repoRoot, 'merge/' + task.id, op.epoch);
    const latest = this.store.tasks.get(task.id);
    if (latest.worktreeAcceptance?.epoch === op.epoch && latest.worktreeAcceptance.releasePending)
      this.store.persist({ ...latest, worktreeAcceptance:{ ...latest.worktreeAcceptance, releasePending:false } });
  },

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
  },

  acceptanceResult(task, options) {
    const operation = this.queueAcceptance(task);
    if (options.waitForMerge !== false) return operation.then(done => this.controlResult(done, options));
    void operation.catch(() => {}); // Errors and the operation ID are available through relay_inspect.
    return this.controlResult(task, options);
  },

  async finishAcceptance(id) {
    const task = this.store.tasks.get(id), operation = task.worktreeAcceptance;
    assertMergeSource(task);
    if (task.status !== 'review' || task.noticeId !== operation.noticeId || task.reviewedNoticeId !== operation.noticeId)
      throw Error('工作树验收事件已改变。');
    let commit;
    try {
      const writers = this.store.writeOwners().filter(other => !other.host && (active.has(other.status) || other.status === 'host') &&
        (inside(task.repoRoot, other.cwd) || inside(other.cwd, task.repoRoot)));
      if (writers.length) throw Object.assign(Error('主工作区有共享写任务正在执行或由发起方接手，请等写入停止后重新验收。'), { mergeStatus:'blocked' });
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
    const done = { ...this.store.tasks.get(id), status:'done', acceptanceNote:operation.note, current:clip(operation.note), lease:false,
      mergeStatus:'merged', mergeError:null, conflicts:[], worktreeAcceptance:{ ...operation, status:'done', commit },
      events:[...task.events] };
    this.store.log(done, 'accepted', done.current);
    this.store.persist(done);
    await this.cleanupAcceptedWorktree(done);
    return this.store.tasks.get(id);
  },
};
