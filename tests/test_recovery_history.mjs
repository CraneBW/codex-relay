import assert from 'node:assert/strict';
import test from 'node:test';
import { findOriginalTurn } from '../src/supervisor/recovery.mjs';

const threadId = 'original-thread';
const marker = '[codex-relay:original]';
const user = text => ({ type:'userMessage', content:[{ type:'text', text }] });
const page = (data, nextCursor = null) => ({ data, nextCursor });
const recent = { id:'recent', status:'completed', items:[user('independent follow-up')] };
const original = { id:'original', status:'completed', items:[user(marker + '\nOriginal task')] };

function protocol(t, steps) {
  let index = 0;
  t.after(() => assert.equal(index, steps.length));
  return { async request(method, args) {
    const [expected, params, result] = steps[index++] ?? [];
    assert.equal(method, expected);
    assert.deepEqual(args, { threadId, ...params });
    if (result instanceof Error) throw result;
    return result;
  } };
}

const latest = result => ['thread/turns/list', { limit:1, itemsView:'full', sortDirection:'desc' }, result];
const older = (itemsView, result) => ['thread/turns/list',
  { limit:itemsView === 'summary' ? 64 : 20, itemsView, sortDirection:'desc', cursor:'older' }, result];
const items = (result, cursor) => ['thread/items/list', { turnId:original.id, limit:100, sortDirection:'asc',
  deferOutput:{ commandExecution:true, mcpToolCall:true }, ...(cursor ? { cursor } : {}) }, result];
const entry = (item, turnId = original.id) => ({ turnId, item });

test('reconciles the newest turn in one request without its unrelated history', async t => {
  const rpc = protocol(t, [latest(page([original], 'older'))]);
  assert.deepEqual(await findOriginalTurn(rpc, { threadId }, marker), original);
});

test('loads the original result and active commands by turn after a compact search', async t => {
  const active = { ...original, status:'inProgress' };
  const live = { type:'commandExecution', status:'inProgress', id:'still-running' };
  const answer = { type:'agentMessage', text:'Exact evidence '.repeat(800) };
  const rpc = protocol(t, [
    latest(page([recent], 'older')),
    older('summary', page([{ ...active, items:[...original.items, { type:'agentMessage', text:'Shortened display' }],
      itemsView:'summary' }])),
    items(page([entry(original.items[0]), entry(live)], 'final-items')),
    items(page([entry(answer), entry({ type:'mcpToolCall', id:'irrelevant' })]), 'final-items'),
  ]);
  const result = await findOriginalTurn(rpc, { threadId }, marker);
  assert.equal(result.status, 'inProgress');
  assert.deepEqual(result.items, [...original.items, live, answer]);
});

test('falls back to exact full history if an older server rejects item pagination', async t => {
  const unsupported = Object.assign(Error('method unavailable'), { rpcCode:-32601 });
  const rpc = protocol(t, [
    latest(page([recent], 'older')),
    older('summary', page([{ ...original, items:[], itemsView:'summary' }])),
    items(unsupported),
    older('full', page([original])),
  ]);
  assert.deepEqual(await findOriginalTurn(rpc, { threadId, turnId:original.id }, marker), original);
});

test('checks full history when the compact view omits the marker', async t => {
  const rpc = protocol(t, [
    latest(page([recent], 'older')),
    older('summary', page([{ ...original, items:[], itemsView:'summary' }])),
    older('full', page([original])),
  ]);
  assert.deepEqual(await findOriginalTurn(rpc, { threadId }, marker), original);
});

test('rejects details from a different turn and leaves transport failures visible', async t => {
  const steps = [
    latest(page([recent], 'older')),
    older('summary', page([{ ...original, itemsView:'summary' }])),
  ];
  await assert.rejects(findOriginalTurn(protocol(t, [...steps, items(page([entry(original.items[0], recent.id)]))]),
    { threadId }, marker), /不同轮次/);
  await assert.rejects(findOriginalTurn(protocol(t, [...steps, items(Error('SSH disconnected'))]),
    { threadId }, marker), /SSH disconnected/);
});
