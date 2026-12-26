import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { owner } from './supervisor/task.mjs';

const ready = new Set(['review','blocked','waiting_user']);
// An unacknowledged result is read from the task ledger. A connection never
// consumes a receipt. The cursor is scoped to this conversation, not the hub.
export async function entryEvents(store,args,signal) {
  const origin = owner(args);
  const { cursor, offset = 0 } = args;
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[\w-]{43}$/.test(cursor) || offset) ||
      !Number.isSafeInteger(offset) || offset < 0) throw Error('请检查回执游标或分页位置。');
  const until = AbortSignal.any([signal,AbortSignal.timeout(18000)]);
  for (;;) {
    const events = [];
    for (const task of store.ownedTasks(origin)) {
      if (!ready.has(task.status)) continue;
      const { id,status,noticeId,title,requestKey,channel,entry } = task;
      events.push({id,status,noticeId,title,requestKey,channel,entry});
    }
    events.sort((a,b) => a.id.localeCompare(b.id));
    const current = createHash('sha256').update(JSON.stringify([origin,events])).digest('base64url');
    if (cursor !== current) return { cursor:current, tasks:events.slice(offset,offset+40),
      nextOffset:offset + 40 < events.length ? offset+40 : null };
    if (until.aborted) return {cursor, tasks:[], nextOffset:null, timedOut:true};
    try { await once(store.changes,'inbox:'+origin,{signal:until}); }
    catch (error) { if (!until.aborted) throw error; }
  }
}
