import { effortName, modelName } from './models.mjs';

export const maxDiscussionNote = 64000;

export const replyText = result =>
  [result?.summary, result?.evidence, result?.disagreement, result?.next].filter(Boolean).join('\n\n');

export const astraSpeaker = ({ model, effort }) =>
  model || effort ? [modelName(model) || 'Astra', effortName(effort)].filter(Boolean).join(' · ') : 'Astra Max';

export const discussionActor = message => message.actor ?? (message.speaker?.startsWith('Astra ') ? 'astra' : 'main');

// Older tasks can retain the acceptance event even when its transcript row is missing.
export function acceptedDiscussionConclusion(task, events = task.events) {
  if (task.status !== 'done') return null;
  const event = events?.findLast(item => ['accepted', 'review', 'host'].includes(item.kind));
  if (event?.kind !== 'accepted' || !event.text?.trim()) return null;
  const actor = discussionActor(event);
  return { speaker:event.speaker ?? (actor === 'astra' ? astraSpeaker(task) : '反重力'), actor, body:event.text, at:event.time };
}
