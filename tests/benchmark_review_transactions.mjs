import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout = '.', countArg = '8', samplesArg = '101'] = process.argv.slice(2);
const count = Number(countArg), samples = Number(samplesArg);
assert(Number.isSafeInteger(count) && count >= 1 && count <= 10);
assert(Number.isSafeInteger(samples) && samples > 0);
const root = resolve(checkout), dir = mkdtempSync(join(tmpdir(), 'relay-review-commits-'));
process.env.CODEX_RELAY_SOCKET_DIR = dir;
const from = name => import(pathToFileURL(join(root, 'src', name)));

try {
  const [{ Store }, { Supervisor }, { contextKey, sign }] = await Promise.all([
    from('store.mjs'), from('supervisor.mjs'), from('context.mjs'),
  ]);
  writeFileSync(contextKey, Buffer.alloc(32, 1), { mode:0o600 });
  const store = new Store(dir);
  try {
    const supervisor = new Supervisor(store), origin = randomUUID();
    const scope = { origin, roots:[root], hostProof:sign(origin, [root]), include:[] };
    const sql = store.db.exec.bind(store.db);
    let commits = 0, cpuMs = 0;
    store.db.exec = statement => {
      const result = sql(statement);
      if (statement === 'COMMIT') commits++;
      return result;
    };
    const timings = [], commitsPerCall = [];
    for (let trial = -10; trial < samples; trial++) {
      const now = new Date().toISOString();
      const tasks = store.persistAll(Array.from({ length: count }, (_, position) => {
        const id = randomUUID(), blocked = position % 4 === 3;
        return { notice:true, task:{ id, origin, cwd:root, requestKey:id, kind:'execution', status:blocked ? 'blocked' : 'review',
          title:'Fixture review', mode:'read', created:now, updated:now, events:[], commands:[],
          result:{ outcome:blocked ? 'blocked' : 'done', summary:'Fixture result', evidence:'Verified evidence', next:'' } } };
      }));
      const items = tasks.map(t => ({ id:t.id, expectedNotice:t.noticeId, action:t.status === 'review' ? 'review' : 'acknowledge' }));
      commits = 0;
      const cpu = process.cpuUsage(), start = performance.now();
      const opened = supervisor.inspect({ ...scope, items });
      const elapsed = performance.now() - start;
      const used = process.cpuUsage(cpu);
      assert.equal(opened.tasks.length, count);
      for (const [index, reply] of opened.tasks.entries()) {
        assert.equal(reply.id, items[index].id);
        assert.equal(reply.task?.handoffState, 'started', reply.error);
        assert.equal(reply.task.noticeId, items[index].expectedNotice);
        assert.equal(reply.task.result.evidence, 'Verified evidence');
      }
      if (trial < 0) continue;
      timings.push(elapsed);
      commitsPerCall.push(commits);
      cpuMs += (used.user + used.system) / 1000;
    }
    timings.sort((a, b) => a - b);
    const percentile = p => +timings[Math.ceil(p * samples) - 1].toFixed(5);
    console.log(JSON.stringify({ revision:execFileSync('git', ['rev-parse', 'HEAD'], { cwd:root, encoding:'utf8' }).trim(),
      node:process.version, count, samples, commitsPerCall:[...new Set(commitsPerCall)].sort((a,b) => a-b),
      p50Ms:percentile(.50), p95Ms:percentile(.95), p99Ms:percentile(.99), cpuMs }, null, 2));
  } finally { store.close(); }
} finally { rmSync(dir, { recursive:true, force:true }); }
