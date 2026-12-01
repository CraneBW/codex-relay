// A partial result borrows only the listing, templates and diff it explicitly acknowledged.
export function mergeBoard(previous, incoming, knownDetail) {
  const board = { ...incoming };
  if (!Object.hasOwn(incoming, 'tasks')) {
    for (const key of ['tasks', 'graphs', 'stats', 'workspaces', 'hasGraphs', 'filteredTotal']) board[key] = previous[key];
  }
  if (!Object.hasOwn(incoming, 'templates') && previous) {
    for (const key of ['templates', 'templatesVersion', 'templateError']) board[key] = previous[key];
  }
  if (incoming.selected?.diffUnchanged) {
    const { diffUnchanged, ...task } = incoming.selected;
    if (task.id !== knownDetail?.id || task.diffKey !== knownDetail.diffKey)
      throw Error('任务变更视图失去同步。');
    board.selected = { ...task, diff:knownDetail.diff };
  }
  return board;
}
