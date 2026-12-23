import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout = '.', historyArg = '10000', sampleArg = '151'] = process.argv.slice(2);
const history = Number(historyArg);
const samples = Number(sampleArg);
assert(Number.isSafeInteger(history) && history >= 1);
assert(Number.isSafeInteger(samples) && samples >= 1);
const root = resolve(checkout);
const scratch = mkdtempSync(join(tmpdir(), 'relay-core-'));
process.env.CODEX_RELAY_SOCKET_DIR = scratch;
const from = name => import(pathToFileURL(join(root, 'src', name)));
const origin = '00000000-0000-4000-8000-000000000001';
const sparseOrigin = '00000000-0000-4000-8000-000000000002';
const cwd = root;
const date = '2026-01-15T13:00:00Z';
const goal = 'Verify the return values and preserve existing error handling.';
const result = { outcome:'done', summary:'All fixture checks passed.', evidence:'See test output.', next:'' };

function task(id, extra) {
  return { id, origin, cwd, kind:'execution', requestKey:id, title:id, goal, mode:'read', status:'done',
    model:'gpt-6-luna', effort:'low', difficulty:'simple', created:date, updated:date,
    events:[], commands:[], result, ...extra };
}

function measure(operation) {
  for (let i = -Math.min(30, samples); i < 0; i++) operation(i);
  const timings = [];
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < samples; i++) {
    const begin = performance.now();
    operation(i);
    timings.push(performance.now() - begin);
  }
  const wall = performance.now() - start;
  const usage = process.cpuUsage(cpu);
  timings.sort((a, b) => a - b);
  const percentile = p => +timings[Math.ceil(p * samples) - 1].toFixed(5);
  return { samples, p50Ms:percentile(.5), p95Ms:percentile(.95), p99Ms:percentile(.99),
    operationsPerSecond:+(samples * 1000 / wall).toFixed(2), cpuMs:(usage.user + usage.system) / 1000 };
}

try {
  const [{ Store }, { Supervisor }, { Notices }, { contextKey, sign }] = await Promise.all([
    from('store.mjs'), from('supervisor.mjs'), from('notices.mjs'), from('context.mjs'),
  ]);
  writeFileSync(contextKey, Buffer.alloc(32, 1), { mode:0o600 });
  let store = new Store(scratch);
  const args = { origin, roots:[root], title:'Review simple case', goal, requestKey:'replay',
    difficulty:'simple', mode:'read', hostProof:sign(origin, [root]) };
  const line = 'Run the same fixture on each candidate and compare the verified outcome.\n';
  const command = { id:'command', command:'npm test', status:'completed', exitCode:0, output:line.repeat(32) };
  const diff = ('--- a/report.txt\n+++ b/report.txt\n' + ('-' + line + '+' + line).repeat(1500)).slice(0, 131072);
  const review = task('review', {
    goal:line.repeat(300), status:'review', commands:[command], command, diff, diffTurnId:'turn',
    changedFiles:[{ path:'report.txt', kind:'update', additions:1500, deletions:1500 }],
    events:Array.from({ length:36 }, () => ({ kind:'command', time:date, text:line.repeat(30) })),
  });
  const future = Date.now() + 3600_000;
  try {
    for (let i = 0; i < history; i += 250) {
      const chunk = Array.from({ length:Math.min(250, history - i) }, (_, j) => {
        const n = i + j;
        const waiting = n % 4 === 0;
        return { task:task('history-' + n, {
          origin:n % 8 === 1 ? origin : 'older-owner-' + (n % 8), status:waiting ? 'review' : 'done',
          ...(n % 50 === 0 ? { diff, diffTurnId:'turn', changedFiles:review.changedFiles } : {}),
        }), notice:waiting };
      });
      store.persistAll(chunk);
    }
    store.persist(task('replay'));
    store.persist(review);
    store.persist(task('visible-owned', { origin:sparseOrigin }));
    store.persist(task('visible-delegated', { delegateOrigin:sparseOrigin, kind:'discussion', status:'review' }));
    store.db.prepare('UPDATE notices SET delivered=1, retry_at=?').run(future);
  } finally { store.close(); }
  store = undefined;
  globalThis.gc?.();

  const started = performance.now();
  const cpu = process.cpuUsage();
  const beforeOpen = process.memoryUsage();
  store = new Store(scratch);
  const openTime = performance.now() - started;
  const openCpu = process.cpuUsage(cpu);
  const afterOpen = process.memoryUsage();
  const supervisor = new Supervisor(store);
  // Isolate admission from process creation and external inference. The live benchmark
  // exercises both with the production worker and the CLI.
  supervisor.execute = entry => store.persist({ ...entry, status:'done', lease:false });
  const sender = new Notices(store, { transport:() => { throw Error('Unexpected delivery'); } });
  try {
    assert.equal(store.tasks.size, history + 4);
    assert.equal((await supervisor.dispatch(args)).id, 'replay');
    const inspect = opts => supervisor.inspect({ origin, roots:[root], hostProof:args.hostProof, id:'review', include:[], ...opts });
    assert.deepEqual(inspect().result, result);
    const bytes = data => Buffer.byteLength(JSON.stringify(data));
    const lightweight = inspect();
    const expanded = inspect({ include:['diff'] });
    assert.equal(expanded.id, review.id);
    assert.equal(expanded.diff, diff);
    const reports = {
      defaultBytes:bytes(lightweight),
      diffBytes:bytes(expanded),
      latency:measure(() => bytes(inspect())),
    };
    const repeated = line.trim();
    const dependencyTasks = new Map(Array.from({ length:24 }, (_, i) => [i, {
      title:'Upstream ' + i, kind:'discussion', current:repeated,
      result:{ summary:repeated, evidence:repeated, disagreement:repeated },
      handoff:{ note:repeated },
    }]));
    const dependent = { dependsOn:[...dependencyTasks.keys()] };
    const pack = () => new Supervisor({ tasks:dependencyTasks, readResult:task => task.result }).dependencyContext(dependent);
    const context = pack();
    const wireContext = JSON.parse(context.trim().split('\n').at(-1));
    const restored = Array.isArray(wireContext) ? wireContext : wireContext.rows.map(row =>
      Object.fromEntries(wireContext.columns.map((key, i) => [key,
        typeof row[i] === 'number' ? row[row[i] - 1] : row[i]])));
    assert.equal(restored.length, dependencyTasks.size);
    for (const source of restored) assert.equal(source.子代理交接纪要, repeated);
    const dependencies = { bytes:Buffer.byteLength(context), latency:measure(pack) };
    const idleSchedule = measure(() => supervisor.schedule());
    const dispatchReplay = measure(() => supervisor.dispatch(args));
    const admission = [];
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      const receipt = await supervisor.dispatch({ ...args, requestKey:'new-' + i });
      admission.push(performance.now() - start);
      assert.equal(receipt.status, 'done');
    }
    admission.sort((a, b) => a - b);
    const admit = p => +admission[Math.ceil(p * samples) - 1].toFixed(5);
    const outbox = measure(() => sender.flush());
    assert.equal(sender.inFlight.size, 0);
    const listContext = caller => ({ origin:caller, roots:[root], hostProof:sign(caller, [root]) });
    const sparse = listContext(sparseOrigin), dense = listContext(origin);
    assert.deepEqual(supervisor.inspect(sparse).tasks.map(task => task.id), ['visible-delegated', 'visible-owned']);
    const conversations = { sparse:measure(() => supervisor.inspect(sparse)), dense:measure(() => supervisor.inspect(dense)) };
    const waiters = Array.from({ length:128 }, () => new AbortController());
    let unrelatedWakeups = 0;
    const pending = waiters.map(({ signal }) => (typeof store.waitTask === 'function'
      ? store.waitTask(review.id, signal)
      : store.wait(store.revision, signal)).then(() => { unrelatedWakeups++; }));
    store.persist({ ...store.tasks.get('replay'), current:'unrelated update' });
    await Promise.resolve();
    const unrelatedWakeupsBeforeAbort = unrelatedWakeups;
    for (const waiter of waiters) waiter.abort();
    await Promise.all(pending);
    console.log(JSON.stringify({
      revision:execFileSync('git', ['rev-parse', 'HEAD'], { cwd:root, encoding:'utf8' }).trim(),
      platform:process.platform, architecture:process.arch, node:process.version,
      history, futureNotices:Math.ceil(history / 4), sqliteBytes:statSync(join(scratch, 'tasks.sqlite')).size,
      open:{ ms:+openTime.toFixed(3), cpuMs:(openCpu.user + openCpu.system) / 1000,
        rssChangeBytes:afterOpen.rss - beforeOpen.rss, heapChangeBytes:afterOpen.heapUsed - beforeOpen.heapUsed },
      idleSchedule, dispatchReplay, dispatchFresh:{ samples, p50Ms:admit(.5), p95Ms:admit(.95), p99Ms:admit(.99) },
      outbox, reports, dependencies, conversations, taskWaiters:{ count:waiters.length, unrelatedWakeups:unrelatedWakeupsBeforeAbort },
      processPeakRssKiB:process.resourceUsage().maxRSS,
    }, null, 2));
  } finally {
    sender.close();
    store.close();
  }
} finally { rmSync(scratch, { recursive:true, force:true }); }
