import { tmpdir } from 'node:os';
import { Codex } from './codex.mjs';
import { executionHost } from './execution.mjs';

// Never initiate SSH from a label found in a backup. The caller explicitly
// selects each target that may be contacted, including 'local'.
export async function checkTargetHistory(tasks, targets) {
  const selected = new Set(targets.map(value => executionHost(value) || 'local'));
  const refs = tasks.filter(t => t.threadId).map(t => ({
    taskId: t.id, target: t.host || 'local', threadId: t.threadId, state: 'unchecked',
  }));
  const available = new Set(refs.map(ref => ref.target));
  for (const target of selected) {
    if (!available.has(target)) throw Error('No recorded thread references for target: ' + target);
    const group = refs.filter(ref => ref.target === target);
    const host = executionHost(target);
    // The history belongs to the target user. It remains queryable even when a
    // task checkout has moved. The SSH launcher only needs an existing directory.
    const rpc = new Codex(host ? '/' : tmpdir(), () => {}, () => {}, undefined, host);
    try {
      await rpc.init();
      for (const ref of group) {
        try {
          const reply = await rpc.request('thread/read', { threadId: ref.threadId, includeTurns: false });
          if (reply?.thread?.id !== ref.threadId) throw Error('Target returned a different thread ID');
          ref.state = 'found';
        } catch (error) {
          ref.state = /not found|no rollout found|does not exist|unknown thread|missing thread/i.test(error.message)
            ? 'missing' : 'unavailable';
          ref.detail = error.message;
        }
      }
    } catch (error) {
      for (const ref of group) {
        ref.state = 'unavailable';
        ref.detail = error.message;
      }
    } finally { await rpc.close(); }
  }
  return refs;
}
