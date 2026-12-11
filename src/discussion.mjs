// Older tasks can retain the acceptance event even when its transcript row is missing.
export function acceptedDiscussionConclusion(task, events = task.events) {
  if (task.status !== 'done') return null;
  const event = events?.findLast(item => ['accepted', 'review', 'host'].includes(item.kind));
  if (event?.kind !== 'accepted' || !event.text?.trim()) return null;
  const actor = event.actor ?? (event.speaker === 'Astra Max' ? 'astra' : 'main');
  return { speaker:event.speaker ?? (actor === 'astra' ? 'Astra Max' : '反重力'), actor, body:event.text, at:event.time };
}
