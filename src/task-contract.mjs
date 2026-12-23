import { codingModels, efforts, sol, astra, supportsUltra } from './models.mjs';
import { maxDiscussionNote } from './discussion.mjs';

// UTF-16 code units match the Node CLI, including for non-BMP text.
export const runningStates = Object.freeze(['starting', 'running', 'stopping']);
export const pendingStates = Object.freeze(['queued', ...runningStates]);
export const terminalLimits = Object.freeze({
  dispatch:24000, discuss:6000, reply:maxDiscussionNote, accept:maxDiscussionNote, steer:10000, 'ask-user':10000,
});
export const executionNoteLimit = 10000;
export const controlNoteLimit = (kind, action) =>
  kind === 'discussion' && ['resume','handover','accept'].includes(action) ? maxDiscussionNote : executionNoteLimit;
export const geminiContract = Object.freeze({
  active:pendingStates, models:codingModels, efforts, ultraModels:codingModels.filter(supportsUltra),
  persistentModel:astra, sol, batch:16,
  // Gemini dispatches execution tasks. The longer allowance is reserved for
  // discussion controls, including a legacy job explicitly handed to this host.
  inboxBytes:400*1024, discussionNote:maxDiscussionNote,
  limits:{ dispatch:terminalLimits.dispatch, accept:executionNoteLimit,
    followup:executionNoteLimit, ask_user:executionNoteLimit },
});
