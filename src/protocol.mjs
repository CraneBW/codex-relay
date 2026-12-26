import { astra } from './models.mjs';

// Keep encoding, decoding and diagnostics on one version table. A new field
// must fail on old workers instead of silently changing the requested action.
export const protocol = Object.freeze({ name:'relay-worker', min:1, max:15 });
export const capabilities = role => [role === 'mcp' ? 'relay_health' : 'health', 'inspect.acknowledge',
  'adopt.scope', 'dispatch.worktree', 'inspect.waitForUser', 'control.resumeIntent', 'control.waitForMerge',
  'board.workspaceHost', 'notice.replyRoute', 'inspect.items', 'dispatch.inputFiles', 'control.items',
  'dispatch.astra63', 'discuss.model', 'discuss.effort', 'effort.persistent', 'discussion.replyFile',
  'inspect.replyOffset', 'execution.replyFile', 'inspect.diffReplyKey', 'dependency.fullText',
  'desktop.linkedWorktree', 'terminal.local', 'notice.routeReady', 'inspect.filesOffset', 'board.filesOffset',
  'dispatch.channel', 'inspect.messagesAfter', 'dispatch.cleanContext',
  ...(role === 'worker' ? ['worker.prepareUpgrade','worker.sharedCapacity','worktree.hub','entry.events'] : [])];

export function requiredVersion(method, a) {
  const inspect = method === 'inspect', control = method === 'control', dispatch = method === 'dispatch';
  const resume = control && a.action === 'resume', adopt = method === 'adopt';
  // New dispatchers require verified fresh contexts, even with no optional fields.
  if (dispatch || method === 'discuss' || method === 'entryEvents' || inspect && (a.messagesAfter !== undefined || a.reference !== undefined) ||
      method === 'desktopWait' && a.progressAfter !== undefined) return 15;
  if (method === 'routeReady' || method === 'prepareUpgrade' ||
      (inspect || method === 'board') && (a.filesOffset !== undefined || a.filesKey !== undefined)) return 14;
  if (inspect && (a.replyOffset !== undefined || a.replyKey !== undefined) || control && a.note?.length > 10000) return 13;
  if (resume && (a.model === astra || a.effort === 'persistent')) return 12;
  if (control && a.items !== undefined) return 11;
  if (inspect && a.items !== undefined) return 9;
  if (a.replyRoute !== undefined) return 7;
  if (control && (a.waitForMerge !== undefined || a.resumeIntent !== undefined) ||
      method === 'board' && a.workspaceHost !== undefined || inspect && a.waitForUser !== undefined) return 6;
  if (adopt && a.scope !== undefined) return 5;
  if (inspect && a.acknowledge) return 4;
  if (control && a.notifyGroup !== undefined || adopt && (a.id !== undefined || a.fromOrigin !== undefined) ||
      control && a.action === 'accept' || inspect && a.review && a.expectedNotice) return 3;
  if (resume || inspect && a.review || adopt) return 2;
  return 1;
}

export function encodeMethod(method, args) {
  const version = requiredVersion(method, args);
  return version === 1 ? method : 'v' + version + '/' + method;
}

export function decodeMethod(wire) {
  const match = typeof wire === 'string' && /^v([1-9]\d*)\/(\w+)$/.exec(wire);
  return match && +match[1] >= 2 && +match[1] <= protocol.max ? match[2] : wire;
}

export function replayableRead(method, a) {
  return method === 'templates' || method === 'board' ||
    (method === 'inspect' && a.items === undefined && !a.review && !a.acknowledge && !a.waitForUser) ||
    (method === 'adopt' && a.scope === undefined && !a.fromOrigin && !a.id);
}
