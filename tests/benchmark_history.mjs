import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [checkout = '.', countArg = '10000', openedArg = '256', fixture] = process.argv.slice(2);
const count = Number(countArg), opened = Number(openedArg), root = resolve(checkout);
assert(Number.isSafeInteger(count) && count > 0);
assert(Number.isSafeInteger(opened) && opened > 0 && opened <= count);
const source = name => import(pathToFileURL(join(root, 'src', name)));
const dbPath = directory => join(directory, 'tasks.sqlite');
const origin = '00000000-0000-4000-8000-000000000001';
const date = '2026-01-15T13:00:00Z';

function sampleTask(index) {
  const id = 'history-' + index;
  const marker = 'Fixture checked item ' + id + ' and recorded the observed values.';
  const commands = Array.from({ length:2 }, (_, n) => ({
    id:id + '/command-' + n, text:'node verify.js ' + n, status:'completed', exitCode:0,
    output:(marker + ' phase ' + n + '\n').repeat(70),
  }));
  const events = Array.from({ length:8 }, (_, n) => ({
    kind:n > 1 ? 'command' : 'started', time:date, text:(marker + ' step ' + n).repeat(3),
  }));
  const goal = (marker + ' Keep the original evidence and verify the result.\n').repeat(22);
  return { id, origin, cwd:'/benchmark/relay-history', requestKey:id, title:'Verify item ' + index, kind:'execution', mode:'read',
    model:'gpt-6.2-sol', effort:'medium', created:date, updated:date,
    status:index % 20 === 19 ? 'review' : index % 20 === 18 ? 'cancelled' : 'done',
    goal, events, commands, command:commands.at(-1),
    result:{ outcome:'done', summary:'Verified ' + id, evidence:marker } };
}

function sampleMemory(before) {
  globalThis.gc();
  const measured = process.memoryUsage();
  return { heapChangeBytes:measured.heapUsed - before.heapUsed, rssChangeBytes:measured.rss - before.rss };
}

function timing(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(5);
  return { samples:sorted.length, p50Ms:percentile(.5), p95Ms:percentile(.95), p99Ms:percentile(.99) };
}

function time(samples, operation) {
  const started = performance.now();
  const result = operation();
  samples.push(performance.now() - started);
  return result;
}

if (!fixture) {
  const { initializeSchema } = await source('store-schema.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'relay-history-'));
  try {
    const db = new DatabaseSync(dbPath(directory));
    try {
      initializeSchema(db);
      const insert = db.prepare('INSERT INTO tasks VALUES(?,?,?,?)');
      db.exec('BEGIN IMMEDIATE');
      for (let i = 0; i < count; i++) {
        const task = sampleTask(i);
        insert.run(task.id, task.origin, task.requestKey, JSON.stringify(task));
      }
      db.exec('COMMIT');
    } finally { db.close(); }
    process.stdout.write(execFileSync(process.execPath, [
      '--expose-gc', '--no-warnings', fileURLToPath(import.meta.url), root, countArg, openedArg, directory,
    ]));
  } finally { rmSync(directory, { recursive:true, force:true }); }
} else {
  const { Store } = await source('store.mjs');
  globalThis.gc();
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage(), start = performance.now();
  const store = new Store(fixture);
  const openMs = performance.now() - start, openCpu = process.cpuUsage(cpu);
  try {
    assert.equal(store.tasks.size, count);
    const open = { ms:+openMs.toFixed(3), cpuMs:(openCpu.user + openCpu.system) / 1000, ...sampleMemory(memory) };
    const full = [], compact = [], board = [], replay = createHash('sha256');
    for (let i = 0; i < opened; i++) {
      const index = Math.floor(i * count / opened);
      const expected = sampleTask(index);
      const task = store.tasks.get(expected.id);
      const basic = time(compact, () => store.view(task, true, { include:[] }));
      const detail = time(full, () => store.view(task, true, { include:['full'] }));
      const selected = time(board, () => store.board({
        selected:task.id, knownRevision:store.revision, limit:1,
      }).selected);
      for (const value of [detail, selected]) {
        const { goal, events, commands, command } = value;
        assert.deepEqual({ goal, events, commands, command },
          { goal:expected.goal, events:expected.events, commands:expected.commands, command:expected.command });
      }
      assert.deepEqual(basic.command, { ...expected.command, output:undefined });
      replay.update(JSON.stringify([basic, detail]));
    }
    const memoryAfterBrowsing = sampleMemory(memory);
    console.log(JSON.stringify({
      revision:execFileSync('git', ['rev-parse', 'HEAD'], { cwd:root, encoding:'utf8' }).trim(),
      node:process.version, platform:process.platform, count, opened,
      sqliteBytes:statSync(dbPath(fixture)).size, open, memoryAfterBrowsing,
      compact:timing(compact), full:timing(full), board:timing(board),
      detailHash:replay.digest('hex'), processPeakRssKiB:process.resourceUsage().maxRSS,
    }, null, 2));
  } finally { store.close(); }
}
