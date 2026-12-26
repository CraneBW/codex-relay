// Real workers, sockets, SQLite and process exits. Only the model is simulated.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { signContext } from '../src/context-proof.mjs';
import { WorkerClient } from '../src/worker-client.mjs';
import { overview } from '../src/hub.mjs';
import { environment, repo } from './release-fixture.mjs';

const tmp = realpathSync.native(mkdtempSync('/tmp/relay-capacity-'));
const hub = process.env.CODEX_RELAY_HUB = join(tmp,'hub');
const cwd = join(tmp,'project');
mkdirSync(cwd);
const workers = [];
async function until(read, description) {
  const end = Date.now() + 60000;
  do {
    const value = await read();
    if (value) return value;
    await delay(60);
  } while (Date.now() < end);
  throw Error(description + ' ' + JSON.stringify(overview().tasks.map(t => t.status)));
}

async function launch(n) {
  const dir = join(tmp, 'w'+n), socket = join(dir, 'sock');
  const origin = randomUUID(), roots = [cwd];
  const env = { ...environment(dir), HOME:tmp, CODEX_HOME:join(tmp,'profile'), CODEX_RELAY_HUB:hub,
    CODEX_RELAY_SOCKET_DIR:socket, CODEX_RELAY_DATA:join(dir,'data'), CODEX_RELAY_MAX_CONCURRENT:'256',
    CODEX_RELAY_CODEX:join(repo,'tests/fake_codex.py'), CODEX_RELAY_TERMINAL:'1',
    RELAY_FIXTURE:dir, CODEX_RELAY_TARGET_DATA:join(tmp,'targets') };
  const processWorker = spawn(process.execPath,[join(repo,'sidecars/events/worker.mjs')],
    { env, stdio:['ignore','ignore','inherit'] });
  const exited = once(processWorker,'exit');
  const client = new WorkerClient(join(socket,'events.sock'));
  const call = (method,fields) => client.request(method, { ...fields, origin, roots,
    hostProof:signContext(join(socket,'context.key'),origin,roots) });
  const worker = { call, client, processWorker, exited,
    submit:key => call('dispatch',{ requestKey:key,title:key,cwd,goal:'HOLD',mode:'read' }) };
  workers.push(worker);
  await until(async () => {
    if (processWorker.exitCode !== null) throw Error('Worker failed to start');
    return existsSync(join(socket,'events.sock')) && await call('health',{});
  }, 'worker connection');
  return worker;
}

try {
  const [a,b,c] = await Promise.all([launch(1),launch(2),launch(3)]);
  const start = Date.now();
  const first = await Promise.all(Array.from({length:64},(_,i) => (i%2 ? a : b).submit('hold'+i)));
  const full = await until(() => {
    const view = overview();
    return view.tasks.filter(t => t.status === 'running').length === 64 && view;
  }, '64 simultaneous turns');
  const timeFull = Date.now() - start;
  assert.equal(full.running,64);
  assert.equal(full.sources.filter(s => s.online).length,3);
  const queued = await c.submit('next');
  assert.equal(queued.status,'queued');
  assert.equal(queued.waitInfo.scope,'global');
  assert.equal((await c.submit('next')).id,queued.id);
  const other = await a.submit('another');
  assert.equal(other.status,'queued');
  const health = await c.call('health',{});
  assert.deepEqual(health.scheduler,{ globalLimit:64, running:64, workerLimit:64, waitingWorkers:2 });
  await delay(350);
  const t0 = Date.now();
  await b.call('control',{ id:first[0].id,action:'steer',note:'finish' });
  const running = async (w,t) => (await w.call('inspect',{ id:t.id,include:[] })).status === 'running';
  await until(() => running(c,queued),'oldest waiter');
  const refillMs = Date.now() - t0;
  assert.equal((await a.call('inspect',{ id:other.id,include:[] })).status,'queued');
  assert.equal(overview().running,64);
  const t1 = Date.now();
  c.processWorker.kill('SIGKILL');
  await c.exited;
  await until(() => running(a,other),'reclaim after killed worker');
  assert.equal(overview().running,64);
  console.log(JSON.stringify({ ok:true, capacity:64, workers:3, fillMs:timeFull, refillMs,
    crashReclaimMs:Date.now()-t1, duplicate:false, fifo:true, model:'fixture' }));
} finally {
  for (const worker of workers) { worker.client.close(); worker.processWorker.kill('SIGTERM'); }
  await Promise.all(workers.map(x => x.exited));
  rmSync(tmp,{recursive:true,force:true});
}
