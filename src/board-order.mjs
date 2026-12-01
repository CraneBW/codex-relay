const ranks = ['blocked', 'waiting_user', 'host', 'running', 'starting', 'stopping', 'review', 'queued', 'upstream_cancelled', 'done', 'cancelled'];

function rank(task) {
  const status = task.status === 'queued' && task.waitInfo?.kind === 'upstream_cancelled' ? 'upstream_cancelled' : task.status;
  const index = ranks.indexOf(status);
  return index === -1 ? ranks.length : index;
}

export const orderTasks = tasks => [...tasks].sort((a, b) => rank(a) - rank(b));
