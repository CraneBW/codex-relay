import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const hooks = JSON.parse(readFileSync(join(repo, 'hooks.json'), 'utf8'));
const [stopCommand, ...stopArgs] = hooks['codex-relay-context'].Stop[0].command.split(/\s+/);
const standalone = new URL('./standalone-node.mjs', import.meta.url).href;
const origin = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
const roots = ['/workspace/project'];
const key = 'test context key';
const idle = { hookEventName: 'Stop', conversationId: origin, workspacePaths: roots,
  terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, continuationActive: false };

async function fixture(t, reply) {
  const dir = mkdtempSync('/tmp/relay-hook-');
  writeFileSync(join(dir, 'context.key'), key);
  const calls = [];
  const server = net.createServer(socket => {
    let input = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      input += chunk;
      let index;
      while ((index = input.indexOf('\n')) >= 0) {
        const request = JSON.parse(input.slice(0, index));
        input = input.slice(index + 1);
        if (request.id === 0) {
          socket.write(JSON.stringify({ id: 0, result: {} }) + '\n');
          continue;
        }
        if (request.cancel) continue;
        calls.push(request);
        if (reply !== undefined) socket.write(JSON.stringify({ id: request.id, result: reply }) + '\n');
      }
    });
  });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  server.listen(join(dir, 'events.sock'));
  await once(server, 'listening');
  return { calls, run: (event, replyRoute = '') => new Promise((resolve, reject) => {
    const child = execFile(stopCommand, stopArgs, {
      cwd: repo, timeout: 3000, env: { ...process.env, PATH: dirname(process.execPath) + ':' + process.env.PATH,
        NODE_OPTIONS: ((process.env.NODE_OPTIONS || '') + ' --import=' + standalone).trim(),
        CODEX_RELAY_SOCKET_DIR: dir, CODEX_RELAY_REPLY_ROUTE: replyRoute },
    }, (error, stdout, stderr) => {
      if (error) reject(error);
      else {
        assert.equal(stderr, '');
        resolve(JSON.parse(stdout));
      }
    });
    child.stdin.end(typeof event === 'string' ? event : JSON.stringify(event));
  }) };
}

test('Stop continues only on a worker-approved first healthy idle turn', async t => {
  const reason = '请核对本对话的待验收事件。';
  const { calls, run } = await fixture(t, { reason });
  const replyRoute = 's-12345678';
  assert.deepEqual(await run(idle, replyRoute), { decision: 'continue', reason });
  assert.deepEqual(calls.shift(), { id: 1, method: 'v7/handoffStop', args: { origin, roots, replyRoute, kind: 'idle',
    hostProof: createHmac('sha256', key).update(JSON.stringify([origin, roots, 'reply-route', replyRoute])).digest('hex') } });
  assert.deepEqual(await run(idle), { decision: 'continue', reason });
  assert.deepEqual(calls[0], { id: 1, method: 'handoffStop', args: { origin, roots, kind: 'idle',
    hostProof: createHmac('sha256', key).update(JSON.stringify([origin, roots])).digest('hex') } });

  for (const overrides of [{ continuationActive: true }, { executionNum: 1 }, { fullyIdle: false },
    { terminationReason: 'USER_CANCELED' }])
    assert.deepEqual(await run({ ...idle, ...overrides }), { decision: 'stop' });
  assert.equal(calls.length, 1);
  assert.deepEqual(await run({ ...idle, terminationReason:'ERROR', error:'HTTP 500' }), { decision:'stop' });
  assert.equal(calls[1].args.kind, 'error');
  assert.equal(calls[1].args.error, undefined);
});

test('Stop reports an explicit quota error and always allows that turn to end', async t => {
  const { calls, run } = await fixture(t, { reason: 'do not continue an error turn' });
  const resetAt = Date.now() + 7200000;
  const error = 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. ' + JSON.stringify({
    reason: 'QUOTA_EXHAUSTED', metadata: { model: 'gemini-4-neon-xhigh', quotaResetTimeStamp: new Date(resetAt).toISOString() },
  });
  const quota = { ...idle, terminationReason: 'ERROR', fullyIdle: false, modelName: 'default-model' };
  assert.deepEqual(await run({ ...quota, error }), { decision: 'stop' });
  assert.equal(calls[0].args.kind, 'quota');
  assert.deepEqual(calls[0].args.evidence, { model: 'gemini-4-neon-xhigh', resetAt });
  assert.equal(calls[0].args.error, undefined);

  const before = Date.now();
  const delayMs = 1392000;
  assert.deepEqual(await run({ ...quota, error: 'Individual quota reached. Resets in 23m12s.' }), { decision: 'stop' });
  assert.equal(calls[1].args.evidence.model, 'default-model');
  assert.ok(calls[1].args.evidence.resetAt >= before + delayMs);
  assert.ok(calls[1].args.evidence.resetAt <= Date.now() + delayMs);

  assert.deepEqual(await run({ ...quota, modelName: undefined, error: 'QUOTA_EXHAUSTED' }), { decision: 'stop' });
  assert.deepEqual(calls[2].args.evidence, { model: null, resetAt: null });
});

test('the installed Stop hook forwards an escaped idle event and a mixed-case error', async t => {
  const reason = '已发现待核对的结果。';
  const { calls, run } = await fixture(t, { reason });
  const escaped = JSON.stringify(idle, null, 2).replace('NO_TOOL_CALL', '\\u004eO_TOOL_CALL');
  assert.deepEqual(await run(escaped), { decision:'continue', reason });
  assert.deepEqual(await run({ ...idle, terminationReason:'eRrOr', fullyIdle:false }), { decision:'stop' });
  assert.deepEqual(calls.map(call => call.args.kind), ['idle', 'error']);
});

test('Stop allows the host to finish when the worker is unresponsive or input is malformed', async t => {
  const { calls, run } = await fixture(t);
  assert.deepEqual(await run(idle), { decision: 'stop' });
  assert.deepEqual(await run('not JSON'), { decision: 'stop' });
  assert.equal(calls.length, 1);
});
