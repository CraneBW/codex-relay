import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/store.mjs';
import { localEndpoint } from '../src/local-endpoint.mjs';
import { environment, repo, success } from './release-fixture.mjs';

const entry = join(repo,'scripts/relay.mjs');
const cli = (env,cwd,...args) => spawnSync(process.execPath,[entry,...args],{env,cwd,encoding:'utf8',timeout:12000});
async function runtime(t) {
  const dir = realpathSync.native(mkdtempSync('/tmp/relay-entry-'));
  const env = { ...environment(dir), CODEX_RELAY_CODEX:join(repo,'tests/fake_codex.py'),
    RELAY_FIXTURE:dir, CODEX_RELAY_TARGET_DATA:join(dir,'targets') };
  const data = join(env.HOME,'.local/state/codex-relay-cli');
  const cwd = join(dir,'project');
  mkdirSync(cwd);
  const worker = spawn(process.execPath,[entry,'--worker'],{env,stdio:['ignore','ignore','inherit']});
  const exited = once(worker,'exit');
  const children = [], clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode) continue;
      const end = once(child,'exit');
      child.kill('SIGTERM');
      await end;
    }
    worker.kill('SIGTERM');
    await exited;
    for (const file of [localEndpoint('cli',data),dir]) rmSync(file,{recursive:true,force:true});
  });
  const run = (...args) => cli(env,cwd,...args);
  for (let attempt=0;attempt<60 && run('health').status!==0;attempt++) await delay(30);
  success(run('health'));
  const connect = async transport => {
    const client = new Client({name:'independent-test',version:'1'});
    clients.push(client);
    await client.connect(transport);
    const call = async (name,args={},fail=false) => {
      const response = await client.callTool({name:'relay_'+name,arguments:args});
      if (fail) return assert.ok(response.isError,'Expected error from '+name);
      assert.ok(!response.isError,response.content[0]?.text);
      return response.structuredContent;
    };
    const catalog = (await client.listTools()).tools.map(t => t.name).sort();
    return { call, catalog, close:() => client.close() };
  };
  const stdio = (name='editor',session='one',extra=[]) => connect(new StdioClientTransport({
    command:process.execPath,args:[entry,'mcp','--client',name,'--session',session,...extra],env,cwd,stderr:'inherit',
  }));
  async function http(name='chat',session='one') {
    const token = randomBytes(32).toString('hex');
    const proc = spawn(process.execPath,[entry,'mcp','--client',name,'--session',session,'--http','0'],{
      cwd, env:{...env,RELAY_MCP_TOKEN:token}, stdio:['ignore','ignore','pipe'],
    });
    children.push(proc);
    const lines = createInterface({input:proc.stderr});
    const [line] = await once(lines,'line',{signal:AbortSignal.timeout(5000)});
    const url = new URL(JSON.parse(line).url);
    assert.equal(url.hostname,'127.0.0.1');
    const headers = {Authorization:'Bearer ' + token};
    const open = () => connect(new StreamableHTTPClientTransport(url,{requestInit:{headers}}));
    return {url,headers,open};
  }
  return {dir,env,cwd,run,stdio,http,children,worker,exited};
}

test('two arbitrary host adapters share a worker, isolate conversations and reconnect across transports', {timeout:45000},async t => {
  const {run,stdio,http} = await runtime(t);
  const one = await stdio(), remote = await http();
  const two = await remote.open();
  assert.deepEqual(one.catalog,two.catalog);
  assert.equal(one.catalog.length,8);
  assert.equal((await one.call('health')).client,'editor');
  assert.equal((await two.call('health')).client,'chat');
  const spec = {requestKey:'same',title:'hand off',goal:'HOLD',channel:'review'};
  await one.call('dispatch',{...spec,host:'elsewhere'},true);
  await one.call('dispatch',{...spec,mode:'write'},true);
  await one.call('dispatch',{...spec,permission:'full'},true);
  await two.call('dispatch',{...spec,cwd:'/etc'},true);
  await two.call('dispatch',{...spec,session:'other'},true);
  const {id} = await one.call('dispatch',spec);
  await one.close();
  const second = await two.call('dispatch',{ ...spec,goal:'BLOCK needs source' });
  assert.notEqual(second.id,id);
  await two.call('inspect',{id},true);
  const three = await stdio('editor','two');
  await three.call('control',{action:'cancel',id},true);
  assert.equal((await three.call('inspect')).total,0);
  const first = await stdio();
  assert.equal((await first.call('dispatch',spec)).id,id);
  await first.call('dispatch',{...spec,channel:'wrong'},true);
  const { cursor } = await first.call('inbox');
  let woke = false;
  const eventPromise = first.call('inbox',{cursor}).then(page => { woke = true; return page; });
  await delay(120);
  assert.equal(woke,false);
  const original = await first.call('inspect',{id});
  assert.equal(original.status,'running');
  await first.call('control',{id,action:'steer',note:'finish'});
  assert.equal((await first.call('wait',{id})).status,'review');
  assert.deepEqual((await eventPromise).tasks.map(task=>task.id),[id]);
  const blocked = await two.call('wait',{id:second.id});
  assert.equal(blocked.status,'blocked');
  const event = {id:second.id,expectedNotice:blocked.noticeId};
  assert.deepEqual((await two.call('inbox')).tasks.map(t => t.noticeId),[blocked.noticeId]);
  await two.call('inspect',{...event,acknowledge:true});
  await two.call('control',{id:second.id,action:'resume',note:'stale'},true);
  await two.call('control',{...event,action:'resume',resumeIntent:'followup',note:'QUICK source found'});
  await two.close();
  const again = await stdio('chat');
  const ready = await again.call('wait',{id:second.id});
  assert.equal(ready.status,'review');
  assert.equal(ready.threadId,blocked.threadId);
  await again.call('inspect',{...event,review:true},true);
  event.expectedNotice = ready.noticeId;
  await again.call('inspect',{...event,review:true});
  assert.equal((await again.call('control',{...event,action:'accept',note:'verified fixture output'})).status,'done');
  assert.deepEqual((await again.call('inbox')).tasks,[]);
  assert.equal(JSON.parse(success(run('status','@same','--client','chat','--session','one','--json'))).id,second.id);
  assert.equal(run('status','@same').status,1);
  assert.equal((await fetch(remote.url,{method:'POST'})).status,401);
  assert.equal((await fetch(remote.url,{method:'POST',headers:{...remote.headers,origin:'https://other.invalid'}})).status,403);
  assert.equal((await fetch(remote.url,{headers:remote.headers})).status,405);
  assert.equal(run('mcp','--client','chat','--session','one','--http','0').status,1);
  const writable = await stdio('build','sample',['--allow-write']);
  const write = await writable.call('dispatch',{...spec,goal:'QUICK',mode:'write'});
  const sameReadOnly = await stdio('build','sample');
  const delivery = await writable.call('wait',{id:write.id});
  assert.equal(delivery.status,'review');
  await sameReadOnly.call('inspect',{id:write.id,review:true,expectedNotice:delivery.noticeId},true);
  await sameReadOnly.call('control',{id:write.id,action:'cancel'},true);
  const discussion = await twoViaHttp(remote);
  assert.equal(discussion.status,'review');
  assert.equal(discussion.kind,'discussion');
  async function twoViaHttp(service) {
    const client = await service.open();
    const { id } = await client.call('discuss',{requestKey:'talk',title:'Tradeoffs',question:'QUICK?',position:'Maybe.'});
    return client.call('wait',{id});
  }
});

test('terminal pipeline, raw replies, keyed pages, summary, host labels and progress are scriptable', {timeout:32000},async t => {
  const {run} = await runtime(t);
  const json = (...args) => JSON.parse(success(run(...args,'--json')));
  const id = success(run('dispatch','--id-only','--channel','team','--key','scan','QUICK GEMINI_ARCHIVE')).trim();
  assert.match(id,/^[a-f0-9-]{36}$/);
  const frames = success(run('watch','@scan','--json')).trim().split('\n').map(x => JSON.parse(x));
  const ready = frames.at(-1);
  assert.equal(ready.event,'result');
  assert.equal(ready.channel,'team');
  const raw = success(run('reply',id.slice(0,8),'--raw'));
  assert.equal(raw,'证据🧭'.repeat(4200)+'原文尾\n\n核对完成');
  assert.equal(success(run('read',id,'--key',ready.result.replyKey,'--all')),raw);
  assert.equal(json('read',id,'--key',ready.result.replyKey,'--all').text,raw);
  assert.equal(json('messages','@scan','--all').messages.length,0);
  assert.equal(json('events').noticeId,ready.noticeId);
  assert.equal(json('ps').tasks[0].channel,'team');
  assert.equal(json('ps').sources[0].online,true);
  assert.equal(json('worktrees','--check').tasks.length,0);
  assert.equal(success(run('run','--raw','QUICK')),'验证交付\n\n测试证据');
  assert.equal(run('run','--input-file','AGENTS.md','QUICK').status,1);
  const patch = json('run','QUICK TELEMETRY_LARGE');
  const checked = json('review',patch.id,'--notice',patch.noticeId);
  assert.match(checked.diffReplyKey,/^diff:/);
  const full = success(run('read',patch.id,'--key',checked.diffReplyKey,'--all'));
  assert.equal(full.length,checked.diffLength);
  assert.ok(full.endsWith('-old\n'));
  const waiting = json('dispatch','HOLD');
  const watch = success(run('watch',waiting.id,'--timeout','1','--json')).trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(watch[0].event,'progress');
  assert.equal(watch.at(-1).waitTimedOut,true);
  assert.equal(json('status',waiting.id).status,'running');
  assert.equal(json('cancel',waiting.id).status,'cancelled');
});


test('a native profile with an unknown instruction source or seeded history never starts a first turn', async t => {
  const {dir,run} = await runtime(t);
  for (const flag of ['injected-source','unknown-sources','unknown-history','unexpected-history']) {
    const file = join(dir,flag);
    writeFileSync(file,'');
    const result = JSON.parse(success(run('run','--json','QUICK '+flag)));
    assert.equal(result.status,'blocked');
    assert.equal(result.threadId,null);
    assert.match(result.result.evidence,/空指令来源|空白的新会话/);
    assert.ok(!readdirSync(dir).some(name=>name.endsWith('.history')));
    unlinkSync(file);
  }
});

test('central worktree checkout is tracked and retained after verified acceptance',async t => {
  const {env,cwd,run} = await runtime(t);
  const git = (...args) => success(spawnSync('git',['-c','user.name=Fixture','-c','user.email=f@example.invalid',...args],
    {cwd,env,encoding:'utf8'}));
  git('init','-q');
  writeFileSync(join(cwd,'base'),'initial');
  git('add','base'); git('commit','-qm','base');
  const json = (...args) => JSON.parse(success(run(...args,'--json')));
  const task = json('run','--worktree','QUICK test');
  assert.equal(task.status,'review');
  assert.equal(task.mode,'write');
  const first = json('worktrees','--check','--repo',cwd);
  assert.equal(first.tasks.length,1);
  const tree = first.tasks[0];
  assert.equal(tree.registered,true);
  assert.equal(tree.location,join(env.HOME,'.local/state/codex-relay-hub/worktrees',task.id));
  json('review',task.id);
  assert.equal(json('accept',task.id,'--notice',task.noticeId,'verified clean tree').status,'done');
  const final = json('worktrees','--check');
  assert.equal(final.tasks[0].state,'archived');
  assert.equal(final.tasks[0].registered,true);
  assert.deepEqual(final.untracked,[]);
  const untracked = join(final.worktreesDir,'untouched');
  mkdirSync(untracked);
  assert.deepEqual(json('worktrees','--check').untracked,[untracked]);
  assert.ok(readdirSync(final.worktreesDir).includes('untouched'));
});

test('pending subscription survives a worker restart without replaying the same receipt', {timeout:21000},async t => {
  const {dir,env,cwd,run,children,worker,exited} = await runtime(t);
  const options = ['--client','editor','--session','one'];
  const issue = key => JSON.parse(success(run('run','--json','--key',key,...options,'QUICK'))).id;
  const a = issue('first');
  const stream = spawn(process.execPath,[entry,'events','--follow','--json','--timeout','14',...options],
    {env,cwd,stdio:['ignore','pipe','inherit']});
  children.push(stream);
  const lines = createInterface({input:stream.stdout})[Symbol.asyncIterator]();
  assert.equal(JSON.parse((await lines.next()).value).id,a);
  worker.kill('SIGTERM');
  await exited;
  await delay(320);
  const replacement = spawn(process.execPath,[entry,'--worker'],{env,stdio:['ignore','ignore','inherit']});
  children.push(replacement);
  for (let attempt=0;attempt<60 && run('health').status!==0;attempt++) await delay(30);
  success(run('health'));
  const b = issue('second');
  const result = await lines.next();
  assert.equal(result.done,false,'stream exited before the second delivery');
  assert.equal(JSON.parse(result.value).id,b);
  assert.notEqual(a,b);
  await lines.return();
});

test('write lock metadata is scoped to the originating terminal conversation', {timeout:18000}, async t => {
  const {run} = await runtime(t);
  const lock = c => JSON.parse(success(run('dispatch','--client',c,'--session','test','--write',
    '--title','private-'+c,'--json','HOLD')));
  const a = lock('editor'), b = lock('chat');
  const waiting = JSON.parse(success(run('status','--client','chat','--session','test',b.id,'--json')));
  assert.equal(waiting.status,'queued');
  assert.equal(waiting.waitInfo.kind,'write_lock');
  assert.ok(!JSON.stringify(waiting).includes('private-editor'));
  assert.ok(!JSON.stringify(waiting).includes(a.id));
  success(run('cancel','--client','chat','--session','test',b.id));
  success(run('cancel','--client','editor','--session','test',a.id));
});

test('public Node entry reads all pending pages and aborts a quiet subscription', {timeout:24000},async t => {
  const {env,cwd,run,worker,exited,children} = await runtime(t);
  const opt = ['--client','editor','--session','sample'];
  const first = JSON.parse(success(run('run',...opt,'--json','QUICK')));
  worker.kill('SIGTERM');
  await exited;
  const store = new Store(join(env.HOME,'.local/state/codex-relay-cli'));
  try {
    const {origin} = store.tasks.get(first.id);
    for (let n=0;n<84;n++) {
      const status = ['review','blocked','waiting_user'][n%3];
      store.persist({ id:randomUUID(),created:new Date().toISOString(),updated:new Date().toISOString(),
        cwd, origin, entry:'editor', status, requestKey:'seed-'+n, title:'seed '+n, mode:'read',
        kind:'execution',goal:'only for this fixture',current:'Awaiting review',noticeId:randomUUID() });
    }
  } finally { store.close(); }
  const next = spawn(process.execPath,[entry,'--worker'],{env,stdio:['ignore','ignore','inherit']});
  children.push(next);
  for (let i=0;i<60 && run('health').status!==0;i++) await delay(30);
  success(run('health'));
  const stream = success(run('events',...opt,'--follow','--timeout','0','--json')).trim().split('\n');
  assert.equal(new Set(stream.map(x=>JSON.parse(x).id)).size,85);
  const sample = `
    import assert from 'node:assert/strict'
    import { connectEntry } from 'codex-relay/entry'
    const r = connectEntry({client:'editor',session:'sample',cwd:process.env.PROJECT})
    const signal = AbortSignal.timeout(1000)
    try {
      const page = await r.call('events')
      assert.equal(page.nextOffset,40)
      await assert.rejects(r.call('events',{offset:page.nextOffset,cursor:page.cursor}))
      await assert.rejects(r.call('dispatch',{cwd:'/'}))
      await assert.rejects(r.call('board'))
      const items = []
      for await (const row of r.events({signal})) items.push(row.id)
      assert.ok(signal.aborted)
      assert.equal(items.length,85)
      assert.equal(new Set(items).size,85)
    } finally { r.close() }
  `;
  success(spawnSync(process.execPath,['--input-type=module','--eval',sample],
    {env:{...env,PROJECT:cwd},cwd:repo,timeout:10000,encoding:'utf8'}));
});

test('stdio EOF releases the adapter socket without cancelling an accepted task', {timeout:16000},async t => {
  const {env,cwd,run,children} = await runtime(t);
  const scope = ['--client','editor','--session','eof'];
  const adapter = spawn(process.execPath,[entry,'mcp',...scope],{env,cwd,stdio:['pipe','pipe','inherit']});
  children.push(adapter);
  const lines = createInterface({input:adapter.stdout})[Symbol.asyncIterator]();
  const send = (method,params,id) => adapter.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n');
  const receive = async id => {
    for (;;) {
      const line = await lines.next();
      assert.equal(line.done,false);
      const packet = JSON.parse(line.value);
      if (packet.id !== id) continue;
      assert.ok(!packet.error && !packet.result.isError);
      return packet.result;
    }
  };
  send('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'pipe',version:'1'}},1);
  await receive(1);
  send('notifications/initialized',{});
  send('tools/call',{name:'relay_dispatch',arguments:{requestKey:'pipe',title:'EOF',goal:'HOLD'}},2);
  const {id} = (await receive(2)).structuredContent;
  const closed = once(adapter,'exit',{signal:AbortSignal.timeout(3000)});
  adapter.stdin.end();
  assert.deepEqual(await closed,[0,null]);
  const task = args => JSON.parse(success(run(...args,...scope,'--json')));
  for (let n=0;n<40 && task(['status',id]).status==='starting';n++) await delay(25);
  assert.equal(task(['status',id]).status,'running');
  task(['steer',id,'finish']);
  assert.equal(task(['wait',id,'--timeout','5']).status,'review');
});

test('a caller keeps its identity through approval, takeover and a Git merge conflict', {timeout:26000}, async t => {
  const {env,cwd,run} = await runtime(t);
  const scope = ['--client','editor','--session','case-1'];
  const json = (...args) => JSON.parse(success(run(...scope,...args,'--json')));
  const approval = json('run','NATIVE');
  assert.equal(approval.status,'blocked');
  assert.match(approval.result.next,/editor/);
  assert.match(json('takeover',approval.id).current,/editor/);
  json('cancel',approval.id);

  const git = (...args) => success(spawnSync('git',['-c','user.name=Fixture','-c','user.email=f@example.invalid',...args],
    {cwd,env,encoding:'utf8'}));
  git('init','-q');
  const commit = text => {
    writeFileSync(join(cwd,'shared.txt'),text+'\n');
    git('add','shared.txt'); git('commit','-qm',text);
  };
  commit('initial');
  const {id} = json('dispatch','--worktree','HOLD');
  let active;
  for (let i=0;i<45;i++) {
    active = json('status',id);
    if (active.status==='running') break;
    await delay(40);
  }
  assert.equal(active.status,'running');
  writeFileSync(join(active.worktreePath,'shared.txt'),'from-worker\n');
  commit('from-base');
  json('steer',id,'finish');
  assert.equal(json('wait',id).status,'review');
  const {noticeId} = json('review',id);
  const refused = run(...scope,'accept',id,'--notice',noticeId,'reviewed shared.txt','--json');
  assert.notEqual(refused.status,0);
  const still = json('status',id);
  assert.equal(still.status,'review');
  assert.equal(still.mergeStatus,'conflict');
  assert.deepEqual(still.conflicts,['shared.txt']);
  assert.match(still.mergeError,/editor/);
  assert.doesNotMatch(still.mergeError,/反重力/);
  assert.equal(git('show','HEAD:shared.txt').trim(),'from-base');
  assert.equal(git('-C',active.worktreePath,'diff','HEAD','--','shared.txt').includes('+from-worker'),true);
  assert.equal(run('--client','editor','--session','case-2','status',id).status,1);
});
