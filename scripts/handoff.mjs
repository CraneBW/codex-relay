import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sign } from '../src/context.mjs';
import { socketPath } from '../src/paths.mjs';
import { WorkerClient } from '../src/worker-client.mjs';
import { currentReplyRoute } from '../src/reply-route.mjs';

const stop = { decision: 'stop' };
const timeoutMs = 450;
const unitMs = { h: 3600000, m: 60000, s: 1000, ms: 1 };

function quotaEvidence(event) {
  if (!/^ERROR$/i.test(event.terminationReason ?? '') || typeof event.error !== 'string') return null;
  const error = event.error;
  if (!/\bQUOTA_EXHAUSTED\b|\bindividual quota reached\b|\bquota (?:is )?exhausted\b/i.test(error)) return null;

  const time = Date.now();
  const timestamp = error.match(/\bquota[_ ]?reset[_ ]?timestamp["']?\s*[:=]\s*["']?([^\s"',}]+)/i)?.[1];
  const absoluteReset = Date.parse(timestamp);
  const delay = error.match(/\b(?:quotaResetDelay|retryDelay)["']?\s*[:=]\s*["']?((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i)?.[1] ??
    error.match(/\bresets in ((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i)?.[1];
  const delayMs = delay ? [...delay.toLowerCase().matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)]
    .reduce((total, [, value, unit]) => total + Number(value) * unitMs[unit], 0) : 0;
  const resetAt = absoluteReset > time ? absoluteReset
    : Number.isFinite(delayMs) && delayMs > 0 ? Math.ceil(time + delayMs) : null;

  const reportedModel = error.match(/["']model["']\s*:\s*["']([a-z0-9_.:/-]{1,120})["']/i)?.[1];
  const model = reportedModel ?? (typeof event.modelName === 'string' &&
    /^[a-z0-9_.:/-]{1,120}$/i.test(event.modelName) ? event.modelName : null);
  return { model, resetAt };
}

async function handle(event) {
  const origin = event?.conversationId;
  if (typeof origin !== 'string' || !origin || (event.hookEventName && event.hookEventName !== 'Stop')) return stop;
  const evidence = quotaEvidence(event);
  const idle = event.terminationReason === 'NO_TOOL_CALL' && event.fullyIdle === true &&
    event.executionNum === 0 && event.continuationActive !== true;
  const error = /^ERROR$/i.test(event.terminationReason ?? '');
  if (!error && !idle) return stop;

  const roots = Array.isArray(event.workspacePaths) ? event.workspacePaths.filter(path => typeof path === 'string') : [];
  const replyRoute = currentReplyRoute();
  const args = { origin, roots, replyRoute, hostProof: sign(origin, roots, replyRoute),
    ...(evidence ? { kind: 'quota', evidence } : { kind: error ? 'error' : 'idle' }) };
  const client = new WorkerClient(socketPath, fileURLToPath(new URL('..', import.meta.url)));
  try {
    const result = await client.request('handoffStop', args, AbortSignal.timeout(timeoutMs));
    if (idle && typeof result?.reason === 'string' && result.reason.trim())
      return { decision: 'continue', reason: result.reason };
    return stop;
  } finally {
    client.close();
  }
}

let response = stop;
try {
  response = await handle(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  // A missing or slow Relay worker must not prevent Antigravity from stopping.
}
console.log(JSON.stringify(response));
