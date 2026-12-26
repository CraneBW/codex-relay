import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { captureWorktreeDiff, createWorktree, mergeWorktree, removeWorktree, worktreeDestination } from './worktrees.mjs';

const inputKeys = ['id', 'title', 'cwd', 'entry', 'replyRoute', 'worktree', 'repoRoot', 'worktreePath', 'worktreeBranch', 'baseCommit',
  'recoveryWorktree', 'noticeId', 'turnId', 'worktreeTarget', 'deliveryTree', 'worktreeAcceptance', 'mergeStatus', 'worktreeCleanedAt'];
const resultKeys = ['worktreeTarget', 'deliveryTree', 'diff', 'diffTurnId', 'diffTruncated', 'changedFiles', 'worktreeReviewDelta'];
function fields(object, keys) {
  const result = Object.fromEntries(keys.filter(key => Object.hasOwn(object, key)).map(key => [key, object[key]]));
  if (result.changedFiles) Object.assign(result, { filesKey:undefined, changedFilesTotal:undefined, fileTotals:undefined });
  return result;
}

if (!isMainThread && workerData?.relayGitJob) {
  const { job, task } = workerData;
  let result;
  try {
    if (job === 'create') {
      createWorktree(task);
      result = task.worktreePhase;
    } else if (job === 'capture') {
      task.worktreeTarget ??= worktreeDestination(task.repoRoot);
      captureWorktreeDiff(task);
    } else if (job === 'merge') {
      if (!task.worktreeTarget || !task.deliveryTree) {
        task.worktreeTarget ??= worktreeDestination(task.repoRoot);
        captureWorktreeDiff(task);
        throw Object.assign(Error('已为旧版任务绑定目标并生成待核对快照，请重新验收。'), { mergeStatus:'changed' });
      }
      result = mergeWorktree(task);
    } else if (job === 'cleanup') result = removeWorktree(task);
    else throw Error('未知 Git 操作。');
    parentPort.postMessage({ fields:fields(task, resultKeys), result });
  } catch (e) {
    parentPort.postMessage({ error:e.message, mergeStatus:e.mergeStatus, conflicts:e.conflicts,
      fields:e.mergeStatus === 'changed' ? fields(task, resultKeys) : {} });
  }
}

export function runWorktreeJob(job, task) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv:[], workerData:{ relayGitJob:true, job, task:fields(task, inputKeys) },
    });
    worker.once('message', packet => {
      if (packet.error) reject(Object.assign(Error(packet.error), packet));
      else resolve(packet);
    });
    worker.once('error', reject);
    worker.once('exit', code => reject(Error('Git 工作线程已退出（状态 ' + code + '）。')));
  });
}
