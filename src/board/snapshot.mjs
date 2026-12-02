// A partial result borrows only the listing, templates and diff it explicitly acknowledged.
export function mergeBoard(previous, incoming, knownDetail) {
  const board = { ...incoming };
  if (!Object.hasOwn(incoming, 'tasks')) {
    for (const key of ['tasks', 'graphs', 'stats', 'workspaces', 'workspaceLocations', 'hasGraphs', 'filteredTotal']) board[key] = previous[key];
  }
  if (!Object.hasOwn(incoming, 'templates') && previous) {
    for (const key of ['templates', 'templatesVersion', 'templateError']) board[key] = previous[key];
  }
  const selected = incoming.selected;
  if (selected?.diffUnchanged || selected?.diffDeferred) {
    const { diffUnchanged, diffDeferred, ...task } = selected;
    const cached = task.diffKey && task.id === knownDetail?.id && task.diffKey === knownDetail.diffKey &&
      typeof knownDetail.diff === 'string' && !knownDetail.diffDeferred;
    if (typeof task.diff === 'string') board.selected = task;
    else if (cached) board.selected = { ...task, diff:knownDetail.diff };
    else if (diffDeferred) board.selected = { ...task, diffDeferred:true };
    else throw Error('任务变更视图失去同步。');
  }
  return board;
}
