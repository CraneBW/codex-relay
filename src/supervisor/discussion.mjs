import { now, terminal } from '../store.mjs';
import { astraSpeaker } from '../discussion.mjs';
import { isDesktopReplyRoute } from '../reply-route.mjs';

export const discussionHost = task => isDesktopReplyRoute(task.replyRoute) ? 'Codex 桌面' : '反重力';

export function discussionReply(task, result) {
  if (task.kind === 'discussion' && result?.disagreement !== undefined)
    return { key:task.runKey + '/reply', speaker:astraSpeaker(task), actor:'astra',
      text:[result.summary, result.evidence, result.disagreement, result.next].filter(Boolean).join('\n\n') };
  return null;
}

export function claimDiscussion(supervisor, t, a, caller) {
  if (t.delegateOrigin) throw Error('讨论已由另一位子代理认领。');
  if (t.status !== 'queued' || !t.awaitingDelegate) throw Error('讨论当前未等待子代理认领。');
  t.delegateOrigin = caller; t.awaitingDelegate = false;
  t.delegateReplyRoute = a.replyRoute;
  const note = a.note?.trim();
  const nextTurn = t.resumePlan?.kind === 'followup' ? t.resumePlan : t;
  if (note) {
    if (!t.threadId) t.initialRunKey = t.runKey;
    nextTurn.prompt += '\n\n反重力子代理认领时补充的材料\n' + note;
    if (nextTurn.question) nextTurn.question.text = nextTurn.prompt;
  }
  supervisor.store.log(t, 'delegate', '直系子代理已认领讨论 ' + caller);
  supervisor.store.persist(t, false, note && nextTurn === t ? { key:t.runKey+'/question', speaker:'反重力', actor:'main', text:t.prompt, amend:true } : null);
  supervisor.schedule();
}

export function handoverDiscussion(supervisor, t, a, caller, main) {
  if (terminal.has(t.status) || (!main && !['queued', 'review', 'blocked', 'waiting_user'].includes(t.status)))
    throw Error('子代理须等待当前轮次结束后交接。主对话可收回未结束的讨论。');
  const notify = !!t.delegateOrigin && ['review', 'blocked'].includes(t.status);
  t.delegateOrigin = null; t.awaitingDelegate = false;
  const note = a.note?.trim();
  if (note) t.handoff = { note, by: caller, at: now() };
  supervisor.store.log(t, 'handover', main ? '主对话已收回讨论控制权' : '子代理已交还讨论控制权');
  supervisor.store.persist(t, notify);
  if (t.status === 'queued') supervisor.schedule();
}
