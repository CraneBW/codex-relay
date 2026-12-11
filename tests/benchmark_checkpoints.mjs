import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout = '.', countArg = '151'] = process.argv.slice(2);
const root = resolve(checkout), count = Number(countArg);
assert(Number.isSafeInteger(count) && count > 0);
const { Store } = await import(pathToFileURL(join(root, 'src/store.mjs')));
const dir = mkdtempSync(join(tmpdir(), 'relay-checkpoints-'));
const wal = join(dir, 'tasks.sqlite-wal');
let store;
try {
  store = new Store(dir);
  // Count appended WAL frames without recycling them during the measurement.
  store.db.exec('PRAGMA wal_autocheckpoint=0');
  const command = { id:'last-command', text:'node validate.js', status:'running', output:'' };
  const task = { id:'checkpoint-task', origin:'benchmark-owner', requestKey:'checkpoint-task',
    title:'Validate checkpoint', kind:'execution', mode:'read', cwd:'/benchmark/checkpoints',
    status:'running', created:'2026-01-15T13:00:00Z', goal:'Run validation and retain command output.',
    command, commands:[{ id:'first-command', text:'cat input.txt', status:'completed', output:'Starting validation' }, command],
    events:[{ kind:'started', text:'Started validation', time:'2026-01-15T13:00:00Z' }] };
  store.persist(task);
  const output = i => ('Verified block of input for the checkpoint benchmark.\n'.repeat(600) + 'Update ' + i).slice(-16000);
  for (let i = 0; i < 30; i++) {
    task.command.output = output(i);
    store.persist(task);
  }
  const offsets = [], startSize = statSync(wal).size, cpuStart = process.cpuUsage();
  for (let i = 0; i < count; i++) {
    task.command.output = output(i + 30);
    const started = performance.now();
    store.persist(task);
    offsets.push(performance.now() - started);
  }
  const cpu = process.cpuUsage(cpuStart);
  const checkpointBytes = Buffer.byteLength(store.db.prepare('SELECT body FROM tasks WHERE id=?').get(task.id).body);
  const walBytes = statSync(wal).size - startSize;
  const expected = { ...task.command };
  store.close();
  store = undefined;
  store = new Store(dir);
  const detail = store.view(store.tasks.get(task.id), true, { include:['activity'] });
  assert.deepEqual(detail.command, expected);
  assert.deepEqual(detail.commands.at(-1), expected);
  offsets.sort((a, b) => a - b);
  const percentile = p => +offsets[Math.ceil(p * count) - 1].toFixed(5);
  console.log(JSON.stringify({
    revision:execFileSync('git', ['rev-parse', 'HEAD'], { cwd:root, encoding:'utf8' }).trim(),
    platform:process.platform, node:process.version, samples:count, checkpointBytes, walBytes,
    cpuMs:(cpu.user + cpu.system) / 1000, p50Ms:percentile(.5), p95Ms:percentile(.95), p99Ms:percentile(.99),
  }, null, 2));
} finally {
  store?.close();
  rmSync(dir, { recursive:true, force:true });
}
