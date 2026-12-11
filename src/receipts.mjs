const active = new Set(['queued', 'starting', 'running', 'stopping']);
const identity = ['id', 'status', 'noticeId', 'threadId'];
const queuedFields = [...identity, 'title', 'host', 'executionCwd', 'sessionName', 'mode', 'model', 'effort',
  'permission', 'sandbox', 'approvalPolicy', 'goalMode', 'current', 'waitInfo', 'schedulingError',
  'worktree', 'worktreePath', 'worktreeBranch', 'notifyGroup', 'delegateOrigin', 'awaitingDelegate'];
const worktreeAcceptanceFields = [...identity, 'current', 'mergeStatus', 'mergeError', 'conflicts',
  'worktreeAcceptance', 'worktreeTarget', 'worktreePath', 'worktreeArchive', 'worktreeCleanupError'];

function pick(reply, fields) {
  return Object.fromEntries(fields.filter(field => reply[field] != null).map(field => [field, reply[field]]));
}

// Keep review evidence, unusual outcomes and explicit detail requests intact.
// Hosts use this after the worker completes so wire/client and storage APIs stay stable.
export function conversationReceipt(method, args, reply) {
  if (!reply?.id || args.include?.length) return reply;
  const control = method === 'control';
  if ((method === 'dispatch' || method === 'discuss' || control && args.action === 'resume') && active.has(reply.status)) {
    const receipt = pick(reply, queuedFields);
    if (!receipt.executionCwd && reply.cwd) receipt.executionCwd = reply.cwd;
    return receipt;
  }
  if (control && args.action === 'accept' && reply.status === 'done')
    return pick(reply, reply.worktree ? worktreeAcceptanceFields : identity);
  return reply;
}
