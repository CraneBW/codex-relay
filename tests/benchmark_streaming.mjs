import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';

const [checkout = '.', workload = 'long', roundsArg = '200', concurrentArg = '8'] = process.argv.slice(2);
const rounds = Number(roundsArg), concurrent = Number(concurrentArg);
assert(Number.isSafeInteger(rounds) && rounds > 0 && Number.isSafeInteger(concurrent) && concurrent > 0);
assert(['short', 'long', 'mixed'].includes(workload));
const root = resolve(checkout);
const { Store } = await import(pathToFileURL(join(root, 'src/store.mjs')));
const { Supervisor } = await import(pathToFileURL(join(root, 'src/supervisor.mjs')));
const dir = mkdtempSync(join(tmpdir(), 'relay-streaming-'));
const wal = join(dir, 'tasks.sqlite-wal');
const long = workload !== 'short';
const started = '2026-01-15T13:00:00.000Z';
const repeated = (size, seed) => (seed + ' 验证结果与运行信息。\n').repeat(size).slice(0, size);
const goal = repeated(long ? 16000 : 160, 'Read the explicitly supplied input and verify the expected result.');
let store;
mock.timers.enable({ apis:['setTimeout'] });

try {
  store = new Store(dir);
  store.db.exec('PRAGMA wal_autocheckpoint=0');
  const pageSize = store.db.prepare('PRAGMA page_size').get().page_size;
  const supervisor = new Supervisor(store);
  const tasks = Array.from({ length:concurrent }, (_, index) => {
    const commands = Array.from({ length:5 }, (_, step) => ({
      id:'command-' + step, text:'read project/input-' + step, status:step === 4 ? 'inProgress' : 'completed',
      code:step === 4 ? null : 0, output:repeated(long ? 2400 : 100, 'check ' + step),
    }));
    const events = Array.from({ length:long ? 36 : 4 }, (_, n) => ({
      time:started, kind:'command', text:repeated(long ? 600 : 40, 'record ' + n),
    }));
    const task = { id:'task-' + index, origin:'owner-' + index % 4, requestKey:'key-' + index,
      model:'gpt-6.2-sol', kind:'execution', mode:'read', status:'running', title:'Verify fixture ' + index,
      created:started, startedAt:started, threadId:'thread-' + index, turnId:'turn-' + index,
      runKey:'run-' + index, cwd:'/benchmark/streaming', goal, prompt:goal, commands, command:commands.at(-1), events };
    const run = { turnId:task.turnId, activeCommands:new Map([[task.command.id, { command:task.command }]]) };
    store.persist(task);
    return { task, run };
  });
  function flush(round) {
    for (const { task, run } of tasks) {
      for (let part = 0; part < 3; part++) {
        supervisor.message(task, run, { method:'item/commandExecution/outputDelta', params:{
          threadId:task.threadId, turnId:task.turnId, itemId:task.command.id,
          delta:repeated(190, 'result ' + task.id + '/' + round + '/' + part),
        } });
      }
      if (workload === 'mixed' && round % 8 === 0) {
        const total = { totalTokens:round * 32, inputTokens:round * 30, outputTokens:round * 2 };
        supervisor.message(task, run, { method:'thread/tokenUsage/updated', params:{
          threadId:task.threadId, turnId:task.turnId, tokenUsage:{ total, last:total },
        } });
      }
    }
    mock.timers.tick(250);
  }

  for (let round = 1; round <= 10; round++) flush(round);
  const elapsed = [], beforeWal = statSync(wal).size, beforeCPU = process.cpuUsage();
  const beforeChanges = store.sequence, beforeWrites = store.db.prepare('SELECT total_changes() AS count').get().count;
  for (let round = 11; round < 11 + rounds; round++) {
    const since = performance.now();
    flush(round);
    elapsed.push(performance.now() - since);
  }
  const cpu = process.cpuUsage(beforeCPU), walBytes = statSync(wal).size - beforeWal;
  const changes = store.sequence - beforeChanges, writes = store.db.prepare('SELECT total_changes() AS count').get().count - beforeWrites;
  const rss = process.resourceUsage().maxRSS;
  const expected = tasks.map(({ task }) => ({ id:task.id, output:task.command.output,
    initial:task.commands[0].output, usage:task.usage }));
  store.close();
  store = undefined;
  store = new Store(dir);
  for (const { id, output, initial, usage } of expected) {
    const task = store.tasks.get(id);
    const detail = store.view(task, true, { include:['activity', 'goal'] });
    assert.equal(detail.command.output, output);
    assert.equal(detail.commands[0].output, initial);
    assert.equal(detail.goal, goal);
    assert.deepEqual(task.usage, usage);
  }
  elapsed.sort((a, b) => a - b);
  const percentile = fraction => +elapsed[Math.ceil(fraction * rounds) - 1].toFixed(5);
  console.log(JSON.stringify({
    revision:execFileSync('git', ['rev-parse', 'HEAD'], { cwd:root, encoding:'utf8' }).trim(),
    platform:process.platform, node:process.version, workload, rounds, concurrent,
    previewDeltas:rounds * concurrent * 3, writes, changes, walBytes, walFrames:walBytes / (pageSize + 24),
    cpuMs:(cpu.user + cpu.system) / 1000, peakRssKiB:rss,
    p50Ms:percentile(.50), p95Ms:percentile(.95), p99Ms:percentile(.99), recovery:'verified',
  }, null, 2));
} finally {
  store?.close();
  mock.timers.reset();
  rmSync(dir, { recursive:true, force:true });
}
