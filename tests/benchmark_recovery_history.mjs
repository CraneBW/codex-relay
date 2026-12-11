import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout = '.', samples = '41'] = process.argv.slice(2);
const rounds = Number(samples);
assert(Number.isSafeInteger(rounds) && rounds > 0);
const root = resolve(checkout);
const { findOriginalTurn } = await import(pathToFileURL(join(root, 'src/supervisor/recovery.mjs')));
const threadId = 'task-history';
const marker = index => '[codex-relay:fixture-' + index + ']';
const jsonResult = JSON.stringify({ outcome:'done', summary:'Fixture result', evidence:'verified '.repeat(780), next:'' });
const log = 'historical command output with reproducible diagnostic evidence\n'.repeat(1120);

function history(count, verbose, active) {
  return Array.from({ length:count }, (_, index) => {
    const running = active && index === count - 1;
    return { id:'turn-' + index, status:running ? 'inProgress' : 'completed', items:[
      { id:'user-' + index, type:'userMessage', content:[{ type:'text', text:marker(index) + '\nCheck the original inputs.' }] },
      { id:'closed-' + index, type:'commandExecution', status:'completed', exitCode:0, command:'read fixtures',
        aggregatedOutput:verbose ? log : 'ok\n' },
      running ? { id:'live', type:'commandExecution', status:'inProgress', command:'check remaining files', aggregatedOutput:'' }
        : { id:'result-' + index, type:'agentMessage', text:index % 2 ? jsonResult : 'Short fixture result ' + index },
    ] };
  });
}

// Serialize and parse the bodies as the production stdio client does. The store
// and model are outside this measurement. The native protocol is checked separately.
function wire(turns) {
  const totals = { calls:0, requestBytes:0, replyBytes:0 };
  const request = async (method, args) => {
    const { cursor = '0', limit, itemsView, turnId, sortDirection, deferOutput } = args;
    assert.equal(args.threadId, threadId);
    const offset = Number(cursor);
    let data, count;
    if (method === 'thread/turns/list') {
      count = turns.length;
      data = turns.slice(count - Math.min(count, offset + limit), count - offset).reverse().map(turn => {
        if (itemsView === 'full') return { ...turn, itemsView:'full' };
        if (itemsView === 'notLoaded') return { ...turn, items:[], itemsView:'notLoaded' };
        assert.equal(itemsView, 'summary');
        const items = turn.items.filter(item => ['userMessage','agentMessage'].includes(item.type))
          .map(item => item.type === 'agentMessage' ? { ...item, text:item.text.slice(0, 80) } : item);
        return { ...turn, items, itemsView:'summary' };
      });
    } else {
      assert.equal(method, 'thread/items/list');
      const items = turns.find(turn => turn.id === turnId).items;
      count = items.length;
      const ordered = sortDirection === 'desc' ? [...items].reverse() : items;
      data = ordered.slice(offset, offset + limit).map(item => {
        const deferred = !!(item.type === 'commandExecution' && item.status === 'completed' &&
          item.aggregatedOutput && deferOutput?.commandExecution);
        return { turnId, item:deferred ? { ...item, aggregatedOutput:null } : item, outputDeferred:deferred };
      });
    }
    totals.calls++;
    totals.requestBytes += Buffer.byteLength(JSON.stringify({ id:totals.calls, method, params:args }) + '\n');
    const reply = JSON.stringify({ id:totals.calls, result:{ data,
      nextCursor:offset + data.length < count ? String(offset + data.length) : null } }) + '\n';
    totals.replyBytes += Buffer.byteLength(reply);
    return JSON.parse(reply).result;
  };
  return { totals, request };
}

const single = history(1, false, false), verbose = history(64, true, false), active = history(64, true, true);
const workloads = [
  { name:'oneShortTurn', turns:single, index:0, known:true },
  { name:'recentKnown', turns:verbose, index:63, known:true },
  { name:'olderKnown', turns:verbose, index:13, known:true },
  { name:'recentLostAcknowledgement', turns:verbose, index:63 },
  { name:'olderLostAcknowledgement', turns:verbose, index:13 },
  { name:'activeKnown', turns:active, index:63, known:true },
  { name:'missing', turns:verbose, index:80 },
];
const results = {};
for (const { name, turns, index, known } of workloads) {
  const timings = [];
  let metrics;
  for (let repetition = -2; repetition < rounds; repetition++) {
    const rpc = wire(turns);
    const start = performance.now();
    const actual = await findOriginalTurn(rpc, { threadId, turnId:known ? 'turn-' + index : null }, marker(index));
    const elapsed = performance.now() - start;
    const expected = turns[index];
    assert.equal(actual?.id, expected?.id);
    assert.equal(actual?.status, expected?.status);
    assert.equal(actual?.items.filter(item => item.type === 'agentMessage').at(-1)?.text,
      expected?.items.filter(item => item.type === 'agentMessage').at(-1)?.text);
    if (expected?.status === 'inProgress')
      assert.equal(actual.items.find(item => item.type === 'commandExecution' && item.status === 'inProgress')?.id, 'live');
    if (repetition >= 0) timings.push(elapsed);
    metrics = rpc.totals;
  }
  timings.sort((a, b) => a - b);
  const percentile = value => +timings[Math.ceil(timings.length * value) - 1].toFixed(4);
  results[name] = { ...metrics, p50Ms:percentile(.5), p95Ms:percentile(.95), p99Ms:percentile(.99) };
}
console.log(JSON.stringify({ revision:execFileSync('git', ['rev-parse', 'HEAD'], { cwd:root, encoding:'utf8' }).trim(),
  node:process.version, platform:process.platform, samples:rounds, cases:results }, null, 2));
