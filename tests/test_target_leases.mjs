import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { releaseTarget, reserveTarget, targetCommand, targetPrefix } from '../src/execution.mjs';

const execute = promisify(execFile);
function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(),'relay-target-')));
  const project = join(tmp,'work'), sub = join(project,'sub'), peer = join(tmp,'peer');
  mkdirSync(sub,{recursive:true}); mkdirSync(peer);
  const alias = join(tmp,'alias'); symlinkSync(project,alias);
  const ssh = join(tmp,'ssh');
  writeFileSync(ssh,'#!/bin/sh\nfor command; do :; done\nexec /bin/sh -c "$command"\n',{mode:0o700});
  const env = { CODEX_RELAY_TARGET_DATA:join(tmp,'registry'), CODEX_RELAY_SSH:ssh };
  const previous = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  t.after(() => {
    for (const [key,value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(tmp,{recursive:true,force:true});
  });
  async function ask(host,cwd,id,epoch,action) {
    const {file,args} = targetCommand(host,cwd,id,epoch,action);
    const {stdout} = await execute(file,args);
    return JSON.parse(stdout.trim().slice(targetPrefix.length));
  }
  return {tmp,project,sub,peer,alias,ask};
}

test('different senders, host aliases, symlinks and renamed paths share target leases', async t => {
  const {tmp,project,sub,peer,alias,ask} = fixture(t);
  const results = await Promise.all([ask('arch-a',sub,'a',1,'reserve'),ask('arch-b',alias,'b',1,'reserve')]);
  assert.deepEqual(results.map(x=>x.status).sort(), ['busy','held']);
  const winner = results[0].status === 'held' ? 'a' : 'b';
  await assert.rejects(reserveTarget(project,'merge/branch',1),/占用/);
  await reserveTarget(peer,'merge/peer',1);
  const renamed = join(tmp,'moved'); renameSync(project,renamed);
  assert.equal((await ask(null,renamed,'c',1,'reserve')).status,'busy');
  await releaseTarget(renamed,winner,1);
  await reserveTarget(renamed,'merge/branch',1);
  await reserveTarget(renamed,'merge/branch',1);
  await releaseTarget(renamed,'merge/branch',1);
  await releaseTarget(renamed,'merge/branch',1);
  await assert.rejects(reserveTarget(renamed,'merge/branch',1),/旧执行代次/);
  await reserveTarget(renamed,'merge/branch',2);
  await assert.rejects(releaseTarget(renamed,'merge/branch',1),/旧操作/);
  assert.equal((await ask('arch-b',renamed,'other',1,'reserve')).status,'busy');
});

test('a guarded writer receives the initialize request on its stdin', async t => {
  const {tmp, project} = fixture(t);
  const {file, args} = targetCommand(null, project, 'rpc-stdin', 1, 'run');
  const runner = execute(file, args, { timeout:10000, env:{ ...process.env, RELAY_FIXTURE:tmp,
    CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py', import.meta.url)) } });
  runner.child.stdin.end(JSON.stringify({ id:1, method:'initialize' }) + '\n');
  const {stdout} = await runner;
  const [ready, reply] = stdout.trim().split('\n');
  assert.equal(JSON.parse(ready.slice(targetPrefix.length)).status, 'ready');
  assert.ok(reply, 'Codex exited before answering the initialize request');
  assert.deepEqual(JSON.parse(reply), { id:1, result:{ userAgent:'fixture', platformOs:'linux' } });
});

test('a waiting guard can appear as (sh) but the gate opens only for its exact marker', async t => {
  const {tmp, project} = fixture(t);
  const preload = join(tmp,'identity.cjs');
  const cli = join(tmp,'cli');
  writeFileSync(cli,'#!/bin/sh\nprintf "started\\n"\n',{mode:0o700});
  writeFileSync(preload,[
    "const api = require('node:child_process');",
    "const original = api.execFileSync, linux = process.platform === 'linux';",
    "Object.defineProperty(process,'platform',{value:'darwin'});",
    "let probes = 0;",
    "api.execFileSync = (cmd,args,opts) => {",
    "  if (cmd !== '/bin/ps' || !args.includes('command=')) return original(cmd,args,opts);",
    "  if (process.env.IDENTITY === 'wrong') return 'Ss sh codex-relay-guard-00000000-0000-0000-0000-000000000000';",
    "  if (process.env.IDENTITY === 'hidden' || ++probes <= 2) return 'RNs  (sh)\\n';",
    "  if (!linux) return original(cmd,args,opts);",
    "  return 'Ss ' + require('node:fs').readFileSync('/proc/'+args[2]+'/cmdline','utf8');",
    "};",
  ].join('\n'));
  for (const condition of ['wrong','hidden','delayed']) {
    const {file,args} = targetCommand(null, project, condition, 1, 'run');
    const run = execute(file, ['--require',preload,...args], { timeout:5000,
      env:{ ...process.env, IDENTITY:condition, CODEX_RELAY_CODEX:cli } });
    run.child.stdin.end();
    if (condition === 'delayed') {
      const {stdout}=await run;
      assert.match(stdout, /^CODEX_RELAY_TARGET .*"ready".*\nstarted\n$/);
    } else {
      await assert.rejects(run,error=>error.stdout==='' && /无法核实执行进程身份/.test(error.stderr));
    }
  }
});

test('a crashed target helper leaves an identifiable group that a reconnect can stop and release', async t => {
  const {tmp,project,ask} = fixture(t);
  const cli = join(tmp,'fixture-cli'), ready = join(tmp,'cli-started');
  writeFileSync(cli,'#!/bin/sh\ntrap "" TERM\n: > "$CLI_READY"\nwhile :; do sleep 1; done\n',{mode:0o700});
  const {file,args} = targetCommand('arch-a',project,'old-run',1,'run');
  const wrapper = spawn(file,args,{env:{...process.env,CODEX_RELAY_CODEX:cli,CLI_READY:ready},stdio:['ignore','pipe','pipe']});
  const exited = once(wrapper,'exit');
  const lines = createInterface({input:wrapper.stdout});
  try {
    const [line] = await once(lines,'line');
    assert.equal(JSON.parse(line.slice(targetPrefix.length)).status,'ready');
    for (let i = 0; i < 200 && !existsSync(ready); i++) await delay(10);
    assert.ok(existsSync(ready),'the writer must be running and ignoring TERM before the launcher dies');
    wrapper.kill('SIGKILL'); await exited;
    assert.equal((await ask(null,project,'new-run',1,'reserve')).status,'busy');
    const receipt = await ask('arch-b',project,'old-run',1,'stop');
    assert.equal(receipt.status,'stopped'); assert.equal(receipt.held,true);
    const wrong = targetCommand('arch-b',project,'old-run',1,'release','other-target');
    await assert.rejects(execute(wrong.file,wrong.args),/身份已改变/);
    const copied = targetCommand(null,project,'old-run',1,'release',receipt.targetId,'stale-launch-at-same-epoch');
    await assert.rejects(execute(copied.file,copied.args),/执行凭据不匹配/);
    assert.equal((await ask(null,project,'new-run',1,'reserve')).status,'busy');
    await releaseTarget(project,'old-run',1);
    await reserveTarget(project,'new-run',1);
  } finally {
    wrapper.kill(); lines.close();
    await ask(null,project,'old-run',1,'release').catch(()=>{});
  }
});


test('a delayed release reply from the first epoch also drains the reopened task release', async t => {
  const {tmp,project} = fixture(t);
  const {Supervisor} = await import('../src/supervisor.mjs');
  const ssh = process.env.CODEX_RELAY_SSH;
  writeFileSync(ssh, '#!/bin/sh\nfor command; do :; done\nanswer=$(/bin/sh -c "$command") || exit 1\n' +
    'if [ ! -e "$CODEX_RELAY_TARGET_DATA/old-ack" ]; then touch "$CODEX_RELAY_TARGET_DATA/old-ack"; ' +
    'while [ ! -e "$CODEX_RELAY_TARGET_DATA/deliver" ]; do sleep 0.05; done; fi\nprintf "%s\n" "$answer"\n');
  const store = {tasks:new Map(), persist(next){this.tasks.set(next.id,next);},writeOwners:()=>[],
    schedulingTasks(){ return [...this.tasks.values()]; }};
  const sup = new Supervisor(store), id='reopened';
  const task = epoch => ({id,host:'fixture',cwd:project,status:'done',targetEpoch:epoch,targetReleasePending:true});
  const ack = join(tmp,'registry','old-ack'), deliver = join(tmp,'registry','deliver');
  try {
    await reserveTarget(project,id,1);
    store.persist(task(1));
    const first = sup.releaseTarget(store.tasks.get(id));
    for(let i=0; i<200 && !existsSync(ack); i++) await delay(10);
    assert.ok(existsSync(ack));
    await reserveTarget(project,id,2);
    store.persist(task(2));
    const second = sup.releaseTarget(store.tasks.get(id));
    writeFileSync(deliver,'');
    await Promise.all([first,second]);
    for(let i=0; i<400 && store.tasks.get(id).targetReleasePending; i++) await delay(10);
    assert.ok(!store.tasks.get(id).targetReleasePending);
    await reserveTarget(project,'next-writer',1);
  } finally {
    writeFileSync(deliver,'');
    await sup.stop();
  }
});

test('only overlapping shared writers wait for the sender’s target-release receipt', async t => {
  const {tmp, project, sub, peer} = fixture(t);
  const {Store} = await import('../src/store.mjs');
  const {Supervisor} = await import('../src/supervisor.mjs');
  const store = new Store(tmp);
  const sup = new Supervisor(store), started = [];
  t.mock.method(sup, 'execute', task => { started.push(task.id); });
  const make = (id, cwd, extra = {}) => ({ id, cwd, host:'fixture', origin:'test', requestKey:id, title:id,
    status:'queued', mode:'write', created:new Date().toISOString(), events:[], ...extra });
  const owner = make('owner', project, {status:'done', lease:false, targetEpoch:1, targetReleasePending:true});
  const first = make('first', project), nested = make('nested', sub);
  const unrelated = [make('sibling', peer), make('reader', project, {mode:'read'}), make('different-host', project, {host:'other'})];
  try {
    await reserveTarget(project, owner.id, 1);
    for (const row of [owner, first, nested, ...unrelated]) store.persist(row);
    const ssh = process.env.CODEX_RELAY_SSH;
    writeFileSync(ssh, '#!/bin/sh\nexit 1\n');
    await sup.releaseTarget(owner);
    sup.schedule();
    assert.deepEqual(started, unrelated.map(task => task.id));
    assert.equal(store.tasks.get(owner.id).targetReleasePending, true);
    assert.equal(store.view(store.tasks.get(nested.id)).waitInfo.blockers[0].id, owner.id);

    writeFileSync(ssh, '#!/bin/sh\nfor command; do :; done\nexec /bin/sh -c "$command"\n');
    sup.targetReleaseRetries.get(owner.id).after = 0;
    await sup.releaseTarget(owner);
    assert.deepEqual(started, [...unrelated.map(task => task.id), first.id]);
    assert.equal(store.tasks.get(owner.id).targetReleasePending, undefined);
    assert.equal(store.tasks.get(nested.id).status, 'queued');
    assert.equal(store.view(store.tasks.get(nested.id)).waitInfo.blockers[0].id, first.id);
  } finally { await sup.stop(); store.close(); }
});
