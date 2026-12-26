import { discussionReadGuide, patchGuide } from './prompt-scope.mjs';
import { pendingStates } from './task-contract.mjs';

const active = new Set(pendingStates);
const identity = ['id', 'status', 'noticeId', 'threadId'];
const execution = ['title', 'entry', 'channel', 'host', 'executionCwd', 'sessionName', 'mode', 'model', 'effort',
  'permission', 'sandbox', 'approvalPolicy', 'goalMode', 'reconciliation'];
const queuedFields = [...identity, ...execution, 'current', 'waitInfo', 'schedulingError',
  'worktree', 'worktreePath', 'worktreeBranch', 'notifyGroup', 'delegateOrigin', 'awaitingDelegate'];
const worktreeAcceptanceFields = [...identity, 'current', 'mergeStatus', 'mergeError', 'conflicts',
  'worktreeAcceptance', 'worktreeTarget', 'worktreePath', 'worktreeArchive', 'worktreeCleanupError'];
const reviewFields = [...identity, ...execution, 'kind', 'result', 'command', 'changedFiles', 'goal', 'reviewPrompt',
  'changedFilesPreview', 'filesKey', 'changedFilesTotal', 'fileTotals', 'readFiles',
  'discussionConclusion', 'handoff', 'handoffState', 'handoffStartedAt', 'handoffDeadlineAt', 'handoffReminderAt',
  'delegateOrigin', 'awaitingDelegate', 'originalOrigin', 'adoptedAt', 'delivery', 'turnId', 'notifyGroup',
  'graphId', 'graphTitle', 'nodeLabel', 'worktree', 'worktreePath', 'worktreeBranch', 'worktreeTarget', 'baseCommit',
  'worktreeReviewDelta', 'worktreeAcceptance', 'mergeStatus', 'diffAvailable', 'diffTruncated', 'diffReplyKey', 'diffLength', 'diffPreviewOnly', 'readDiff'];
const linkedEvidence = ['acceptanceCriteria', 'dependsOn', 'upstreams', 'downstreams'];

function deliveryItem(task) {
  if (!task) return task;
  const delta = task.worktreeReviewDelta;
  if (task.diffTruncated || delta?.truncated || task.diffLength > 8000 || delta?.diffLength > 8000) {
    task = { ...task, readDiff:patchGuide };
    if (task.diffReplyKey && task.diff?.length > 8000)
      Object.assign(task, { diff:task.diff.slice(0, 600).replace(/[\uD800-\uDBFF]$/, '') + '…', diffPreviewOnly:true });
    if (delta?.diffReplyKey && delta.diff?.length > 8000)
      task.worktreeReviewDelta = { ...delta, diff:delta.diff.slice(0, 600).replace(/[\uD800-\uDBFF]$/, '') + '…', diffPreviewOnly:true };
  }
  if (!task?.result?.replyKey || task.result.replyLength <= 8000) return task;
  const { result:reply, ...meta } = task;
  const preview = { ...reply };
  for (const key of ['summary','evidence','disagreement','next']) {
    const text = reply[key];
    if (typeof text === 'string' && text.length > 600) preview[key] = text.slice(0, 600).replace(/[\uD800-\uDBFF]$/, '') + '…';
  }
  // Put the location before any large task metadata, even in an expanded review.
  const readFull = discussionReadGuide;
  return { result:{ previewOnly:true, readFull, ...preview }, ...meta };
}

export function deliveryReceipt(method, args, reply) {
  if (!['inspect','desktopWait','control'].includes(method) ||
      args.include?.some(section => section === 'full' || section === 'discussion')) return reply;
  if (method === 'inspect' && args.items && reply?.tasks)
    return { ...reply, tasks:reply.tasks.map(item => item.task ? { ...item, task:deliveryItem(item.task) } : item) };
  return deliveryItem(reply);
}

function pick(reply, fields) {
  return Object.fromEntries(fields.filter(field => reply[field] != null).map(field => [field, reply[field]]));
}

function executionReceipt(reply, fields) {
  const receipt = pick(reply, fields);
  if (!receipt.executionCwd && reply.cwd) receipt.cwd = reply.cwd;
  return receipt;
}

function reviewReceipt(reply) {
  if (!reply?.id || !['review', 'blocked'].includes(reply.status) || Object.hasOwn(reply, 'diff') ||
      reply.mergeError || reply.conflicts?.length) return reply;
  const receipt = executionReceipt(reply, reviewFields);
  for (const field of linkedEvidence) if (reply[field]?.length) receipt[field] = reply[field];
  for (const field of ['deliveryError', 'handoffError', 'worktreeCleanupError'])
    if (reply[field]) receipt[field] = reply[field];
  if (reply.current && reply.current !== reply.result?.summary) receipt.current = reply.current;
  if (reply.handoffNoticeId && reply.handoffNoticeId !== reply.noticeId) receipt.handoffNoticeId = reply.handoffNoticeId;
  if (reply.timeouts && Object.keys(reply.timeouts).length) receipt.timeouts = reply.timeouts;
  return receipt;
}

// Format the outcome after the supervisor validates and processes the request.
// Keep explicit details and unresolved merge evidence intact.
export function conversationReceipt(method, args, reply) {
  if (args.include?.length || args.includeDiff) return reply;
  if (method === 'inspect') {
    if (args.review || args.acknowledge) return reviewReceipt(reply);
    if (!args.items || !Array.isArray(reply?.tasks)) return reply;
    const tasks = reply.tasks.map(item => {
      const task = reviewReceipt(item.task);
      return task === item.task ? item : { ...item, task };
    });
    return { ...reply, tasks };
  }
  if (!reply?.id) return reply;
  const control = method === 'control';
  if ((method === 'dispatch' || method === 'discuss' || control && args.action === 'resume') && active.has(reply.status))
    return executionReceipt(reply, queuedFields);
  if (control && args.action === 'accept' && reply.status === 'done')
    return pick(reply, reply.worktree ? worktreeAcceptanceFields : identity);
  return reply;
}
