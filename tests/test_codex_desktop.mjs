import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { repo, environment, success } from './release-fixture.mjs';

test('Codex desktop wakes the signed original conversation with review and blocker notifications', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/relay-desktop-test-'));
  const project = join(dir, 'project'), home = join(dir, 'profile');
  mkdirSync(project); mkdirSync(home);
  const env = { ...environment(dir), CODEX_HOME:home, CODEX_RELAY_CODEX:join(repo,'tests/fake_codex.py'),
    RELAY_FIXTURE:dir, CODEX_RELAY_TARGET_DATA:join(dir,'targets') };
  const endpoint = join('/tmp','codex-relay-desktop-' + process.getuid() + '-' +
    createHash('sha256').update(home).digest('hex').slice(0,16));
  const entry = join(repo,'scripts/codex-desktop.mjs');
  const desktop = join(home,'codex-relay-desktop');
  mkdirSync(desktop,{ mode:0o700 });
  const appSocket = join(desktop,'app-server.sock');
  const owner = '11111111-2222-4333-8444-555555555555';
  const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const events = [];
  const http = createServer();
  const app = new WebSocketServer({ server:http, path:'/rpc' });
  app.on('connection',connection => connection.on('message',data => {
    const { id, method, params } = JSON.parse(data);
    if (id === undefined) return;
    let result = {};
    if (method === 'thread/read') result = { thread:{ id:params.threadId, status:{ type:'idle' } } };
    if (method === 'turn/start') events.push(params);
    connection.send(JSON.stringify({ id, result }));
  }));
  http.listen(appSocket); await once(http,'listening'); chmodSync(appSocket,0o600);
  const sent = async notice => {
    for(let i=0;i<120;i++) {
      const event = events.find(packet => packet.toolOutput.output.includes(notice));
      if(event) return event;
      await delay(20);
    }
    assert.fail('没有投递到桌面 App Server');
  };
  const proc = spawn(process.execPath,[entry,'worker'],{ env, stdio:['ignore','ignore','inherit'] });
  const exited = once(proc,'exit');
  const client = new Client({ name:'relay-desktop-test', version:'1.0.0' });
  t.after(async () => {
    await client.close();
    for (const connection of app.clients) connection.terminate();
    app.close();
    http.close();
    proc.kill('SIGTERM');
    await exited;
    rmSync(endpoint,{ recursive:true, force:true });
    rmSync(dir,{ recursive:true, force:true });
  });
  for (let i=0; i<100 && !existsSync(join(endpoint,'events.sock')); i++) await delay(20);
  await client.connect(new StdioClientTransport({ command:process.execPath, args:[entry,'mcp'], env }));
  function hook(event, args = {}, session = owner, permission = 'default') {
    return JSON.parse(success(spawnSync(process.execPath,[entry,'hook'],{ env, encoding:'utf8',
      input:JSON.stringify({ hook_event_name:event, session_id:session, cwd:project, tool_input:args, permission_mode:permission }),
      timeout:4000,
    })));
  }
  const args = (input, session, permission) => hook('PreToolUse',input,session,permission).hookSpecificOutput.updatedInput;
  const call = (name, args) => client.callTool({ name:'relay_' + name, arguments:args });
  const spec = { title:'Community test', requestKey:'community-test', goal:'HOLD', mode:'read',
    model:'gpt-6.3-astra', effort:'high' };
  assert.equal((await call('dispatch',spec)).isError,true);
  assert.equal((await call('dispatch',{ ...args({ ...spec, mode:'write' },owner,'plan'), desktopReadOnly:false })).isError,true);
  const dispatched = await call('dispatch',args(spec));
  assert.equal(dispatched.isError,undefined);
  assert.equal(dispatched.structuredContent.executionCwd, project);
  assert.equal(dispatched.structuredContent.model, spec.model);
  assert.equal(dispatched.structuredContent.effort, spec.effort);
  assert.equal(dispatched.structuredContent.usage, undefined);
  assert.deepEqual(JSON.parse(dispatched.content[0].text), dispatched.structuredContent);
  const id = dispatched.structuredContent.id;
  assert.equal((await call('inspect',args({ id },other))).isError,true);
  let finished = false;
  const pending = call('wait',args({ id })).then(reply => { finished = true; return reply; });
  assert.equal((await call('wait',args({ id },other))).isError,true);
  for (let attempt = 0; attempt < 100; attempt++) {
    const active = (await call('inspect',args({ id }))).structuredContent;
    if (active.status === 'running') break;
    assert.ok(attempt < 99, 'Codex did not start the held task');
    await delay(20);
  }
  assert.equal(finished,false);
  assert.equal((await call('control',args({ id, action:'steer', note:'finish' }))).isError,undefined);
  const waiting = await pending;
  const task = waiting.structuredContent;
  assert.equal(task.status,'review');
  assert.match(task.sessionName,/^Codex桌面派出_/);
  assert.equal(task.executionCwd,project);
  const completion = await sent(task.noticeId);
  assert.equal(completion.threadId,owner);
  assert.deepEqual(completion.input,[]);
  assert.match(completion.toolOutput.output, /relay_inspect\(review: true\)[\s\S]*relay_control\(accept\)/);
  assert.match(hook('SessionStart').hookSpecificOutput.additionalContext,/空闲时会自动唤醒/);
  const started = await call('inspect',args({ id, review:true, expectedNotice:task.noticeId }));
  assert.equal(started.isError,undefined);
  assert.deepEqual(started.structuredContent.result, task.result);
  assert.equal(started.structuredContent.noticeId, task.noticeId);
  assert.equal(started.structuredContent.usage, undefined);
  const acceptance = { action:'accept', items:[{ id, expectedNotice:task.noticeId, note:'Verified fixture output.' }] };
  assert.equal((await call('control',args(acceptance,owner,'plan'))).isError,true);
  assert.equal((await call('control',args(acceptance))).structuredContent.tasks[0].status,'done');
  const followup = await call('control',args({ id, action:'resume', note:'QUICK verify the same directory' }));
  assert.equal(followup.isError,undefined);
  const resumed = (await call('wait',args({ id }))).structuredContent;
  assert.equal(resumed.threadId,task.threadId);
  assert.equal(resumed.sessionName,task.sessionName);
  assert.notEqual(resumed.noticeId,task.noticeId);
  const blocker = (await call('dispatch',args({ ...spec, requestKey:'community-blocker', goal:'BLOCK needs input' }))).structuredContent;
  const blocked = (await call('wait',args({ id:blocker.id }))).structuredContent;
  assert.equal(blocked.status,'blocked');
  assert.equal((await sent(blocked.noticeId)).threadId,owner);
  assert(!events.some(event => event.threadId === other));
  const [resource] = (await client.listResources()).resources;
  const panel = await client.readResource({ uri:resource.uri });
  assert.match(panel.contents[0].text,/data-relay-host="codex-desktop"/);
});
