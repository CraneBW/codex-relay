import { conversationAdoptionRequested } from './adoption-intent.mjs';
import { signPayload } from './context-proof.mjs';

const uuid = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
const adoptPrefix = /^(?:\/relay_adopt\s+|(?:请|麻烦)?\s*(?:帮我\s*)?(?:接管|接手|对接)\s*|(?:please\s+)?(?:adopt|take over)\s+)/iu;
const references = new Map([['这个任务',1], ['这张单',1], ['这两个任务',2], ['这两张单',2]]);
const idsIn = text => [...new Set((text.match(uuid) ?? []).map(id => id.toLowerCase()))];

function taskAdoptionRequested(text, previous, id) {
  if (!adoptPrefix.test(text)) return false;
  const rest = text.replace(adoptPrefix, '').replace(/[。.!！’‘'"\s]+$/u, '').trim();
  const ids = idsIn(rest);
  const separator = rest.replace(uuid, '').replace(/(?:任务|派单|tasks?|and)|[和、,，:：\s]/giu, '');
  if (ids.length && !separator) return ids.includes(id.toLowerCase());
  const count = references.get(rest);
  if (!count) return false;
  const preceding = idsIn(previous);
  return preceding.length === count && preceding.includes(id.toLowerCase());
}

export function trackDshAdoption(ctx) {
  const turns = new WeakMap();
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      const state = turns.get(session);
      if (state) state.input = '';
      return;
    }
    if (event.type !== 'user/message') return;
    const message = event.data.message ?? event.data;
    if (message.source?.kind !== 'user') return;
    const input = message.content.filter(block => block.type === 'text').map(block => block.text).join(' ').trim();
    const state = turns.get(session) ?? { input:'', latest:'', previous:'' };
    state.previous = state.latest;
    state.input = state.latest = input;
    turns.set(session, state);
  });
  return (session, args, { origin, roots }, key) => {
    const { input = '', previous = '' } = turns.get(session) ?? {};
    if (args.scope === 'conversation') {
      const title = args.sourceTitle?.trim().replace(/\s+/g, ' ') || null;
      if (!conversationAdoptionRequested(input, title)) throw Error('请先明确要求「查看之前派出去的任务」，或点名接管候选对话。');
      return signPayload(key, [origin, roots, 'adopt-conversation', title]);
    }
    if (args.id) {
      if (!taskAdoptionRequested(input, previous, args.id)) throw Error('请先明确说「接管任务」并给出该任务，或说「查看之前派出去的任务」。');
      return signPayload(key, [origin, roots, 'adopt', args.id]);
    }
  };
}
