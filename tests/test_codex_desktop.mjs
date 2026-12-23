import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { repo, environment, json, success } from './release-fixture.mjs';

test('desktop installer binds discussion to the calling thread and keeps other hooks scoped', t => {
  const dir = realpathSync(mkdtempSync('/tmp/relay-plugin-test-'));
  t.after(() => rmSync(dir,{ recursive:true, force:true }));
  const env = environment(dir);
  mkdirSync(env.CODEX_HOME);
  success(spawnSync(process.execPath,[join(repo,'scripts/install-codex-desktop.mjs'),'--plugin-only','--codex','/usr/bin/true'],
    { env, encoding:'utf8', timeout:6000 }));
  const plugin = join(env.CODEX_HOME,'codex-relay-marketplace','plugins','codex-relay-desktop');
  const descriptor = json(join(plugin,'.codex-plugin/plugin.json'));
  assert.equal(descriptor.skills,'./skills/');
  const playbook = join('skills','codex-playbook','SKILL.md');
  assert.deepEqual(readFileSync(join(plugin,playbook)),readFileSync(join(repo,playbook)));
  writeFileSync(join(plugin,playbook),'outdated guide');
  success(spawnSync(process.execPath,[join(repo,'scripts/install-codex-desktop.mjs'),'--plugin-only','--codex','/usr/bin/true'],
    { env, encoding:'utf8', timeout:6000 }));
  assert.deepEqual(readFileSync(join(plugin,playbook)),readFileSync(join(repo,playbook)));
  const { hooks } = json(join(plugin,'hooks/hooks.json'));
  const pattern = new RegExp(hooks.PreToolUse[0].matcher);
  assert.ok(pattern.test('mcp__plugin_codex-relay-desktop_codex-relay-desktop__relay_discuss'));
  assert.ok(pattern.test('mcp__codex_relay_desktop__relay_dispatch'));
  assert.ok(!pattern.test('mcp__unrelated__relay_discuss'));
  assert.ok(!pattern.test('mcp__codex_relay_desktop__relay_board'));
  assert.equal(!!hooks.PostToolUse?.[0].hooks[0].async,process.platform === 'darwin');
  assert.equal(!!hooks.UserPromptSubmit,process.platform === 'darwin');
});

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
  const guide = hook('SessionStart').hookSpecificOutput.additionalContext;
  assert.match(guide,/relay_discuss/);
  assert.match(guide,/relay_wait/);
  assert.match(guide,/6.3 \/ max/);
  assert.match(guide,/持续模式.*effort=persistent/);
  const started = await call('inspect',args({ id, review:true, expectedNotice:task.noticeId }));
  assert.equal(started.isError,undefined);
  assert.deepEqual(started.structuredContent.result, task.result);
  assert.equal(started.structuredContent.noticeId, task.noticeId);
  assert.equal(started.structuredContent.usage, undefined);
  const acceptance = { action:'accept', items:[{ id, expectedNotice:task.noticeId, note:'Verified fixture output.' }] };
  assert.equal((await call('control',args(acceptance,owner,'plan'))).isError,true);
  assert.equal((await call('control',args(acceptance))).structuredContent.tasks[0].status,'done');
  const followup = await call('control',args({ id, action:'resume', effort:'persistent', note:'QUICK verify the same directory' }));
  assert.equal(followup.isError,undefined);
  const resumed = (await call('wait',args({ id }))).structuredContent;
  assert.equal(resumed.threadId,task.threadId);
  assert.deepEqual([resumed.model,resumed.effort,resumed.mode],['gpt-6.3-astra','persistent','read']);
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

  // Reproduce Desktop dispatching from a parent folder into existing sibling Git trees.
  const nested = join(project, 's1', 'lumix-s1');
  mkdirSync(nested, {recursive:true});
  const git = (...args) => success(spawnSync('git', ['-C',nested, ...args],{env,encoding:'utf8'}));
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=test@localhost','commit','--allow-empty','-qm','base');
  const tree = join(home,'worktrees','s1-guides-1221','lumix-s1');
  git('worktree','add','-q','--detach',tree);
  const target = { ...spec, requestKey:'linked-task', cwd:tree, goal:'QUICK verify linked checkout', mode:'write' };
  const linked = await call('dispatch',args(target));
  assert.equal(linked.isError, undefined, linked.content[0].text);
  const done = await call('wait',args({id:linked.structuredContent.id}));
  assert.equal(done.structuredContent.executionCwd,tree);
  assert.equal(done.structuredContent.status,'review');
  assert.equal((await call('dispatch',args(target,owner,'plan'))).isError,true);
  const invalid = await call('dispatch',args({ ...target, cwd:dir, roots:[dir], workspace_roots:[dir] }));
  assert.equal(invalid.isError,true);
  assert.match(invalid.content[0].text,/Codex 桌面/);
  assert.doesNotMatch(invalid.content[0].text,/反重力/);
  const discussion = (await client.listTools()).tools.find(tool => tool.name === 'relay_discuss').inputSchema;
  assert.equal(discussion.properties.effort.default, 'max');
  assert.equal(discussion.properties.effort.enum[0], 'max');
  assert.equal(discussion.properties.model.enum[0], 'gpt-6.3-astra');
  for (const key of ['delegate','delegateOrigin','worktree','sandbox','approvalPolicy'])
    assert.equal(discussion.properties[key],undefined);
  const question = { title:'Desktop discussion', requestKey:'discuss-1', question:'QUICK verify', position:'Uncertain' };
  assert.equal((await call('discuss',question)).isError,true);
  assert.equal((await call('discuss',args({ ...question, host:'arch', cwd:'/tmp' },owner,'plan'))).isError,true);
  const opened = await call('discuss',args(question,owner,'plan'));
  assert.equal(opened.isError,undefined,opened.content[0].text);
  const first = (await call('wait',args({ id:opened.structuredContent.id }))).structuredContent;
  assert.deepEqual([first.status,first.model,first.effort,first.mode],['review','gpt-6.3-astra','max','read']);
  assert.equal((await sent(first.noticeId)).threadId,owner);
  const review = { id:first.id, expectedNotice:first.noticeId, review:true };
  assert.equal((await call('inspect',args(review,other))).isError,true);
  assert.ok((await call('inspect',args(review))).structuredContent.reviewPrompt);
  const again = await call('control',args({ id:first.id, action:'resume', note:'QUICK compare', effort:'high' }));
  assert.equal(again.isError,undefined,again.content[0].text);
  const next = (await call('wait',args({ id:first.id }))).structuredContent;
  assert.equal(next.threadId,first.threadId);
  assert.equal(next.effort,'high');
  await sent(next.noticeId);
  await call('inspect',args({ ...review,expectedNotice:next.noticeId }));
  const answer = await call('control',args({ id:first.id, action:'accept', expectedNotice:next.noticeId,
    note:'Verified both rounds', include:['discussion'] }));
  assert.deepEqual(answer.structuredContent.discussion.map(item=>item.speaker),
    ['Codex 桌面','Astra 6.3 · max','Codex 桌面','Astra 6.3 · high','Codex 桌面']);

  const long = (await call('discuss',args({ ...question, requestKey:'long', question:'QUICK LONG_ASTRA',
    position:'原'.repeat(6900), materials:'材'.repeat(9800) + '材料尾' }))).structuredContent;
  const settled = (await call('wait',args({ id:long.id }))).structuredContent;
  assert.equal(settled.status, 'review');
  await sent(settled.noticeId);
  const checked = (await call('inspect',args({ id:long.id, review:true, expectedNotice:settled.noticeId }))).structuredContent;
  assert.equal(checked.result.previewOnly,true);
  assert.match(checked.result.readFull,/replyOffset/);
  const { replyFile, replyKey, replyLength } = checked.result;
  assert.equal(replyFile,settled.result.replyFile);
  assert.ok(replyFile.startsWith(join(desktop,'discussion-replies') + '/'));
  assert.equal(statSync(replyFile).mode & 0o777,0o600);
  const expected = ['甲'.repeat(2999) + '🌱' + '结'.repeat(5000) + '结论尾', '证据'.repeat(12000) + '证据尾',
    '反例'.repeat(3200) + '分歧尾', '建议'.repeat(2400) + '建议尾'].join('\n\n');
  assert.equal(readFileSync(replyFile,'utf8'),expected);
  assert.equal(replyLength,expected.length);
  const full = (await call('inspect',args({ id:long.id, include:['discussion'] }))).structuredContent;
  assert.ok(full.discussion[0].body.endsWith('材料尾'));
  assert.equal(full.discussion[1].body,expected);
  assert.ok(full.result.next.endsWith('建议尾'));
  assert.equal((await call('inspect',args({ id:long.id, replyOffset:0 },other))).isError,true);
  assert.equal((await call('inspect',args({ id:long.id, replyOffset:3000 }))).isError,true);
  assert.equal((await call('inspect',args({ id:first.id, replyKey, replyOffset:0 }))).isError,true);
  rmSync(replyFile);
  let replyOffset = 0, joined = '';
  do {
    const part = (await call('inspect',args({ id:long.id, replyKey, replyOffset }))).structuredContent;
    assert.equal(part.replyKey,replyKey);
    assert.equal(part.replyOffset,replyOffset);
    assert.ok(part.text.isWellFormed());
    joined += part.text;
    replyOffset = part.nextOffset;
  } while (replyOffset !== null);
  assert.equal(joined,expected);
  assert.equal(readFileSync(replyFile,'utf8'),expected);
  const conclusion = '独立核对🌱'.repeat(10666) + '结论末尾';
  assert.equal(conclusion.length,64000);
  const accepted = (await call('control',args({ id:long.id, action:'accept', note:conclusion,
    expectedNotice:settled.noticeId, include:['discussion'] }))).structuredContent;
  assert.equal(accepted.discussionConclusion.body,conclusion);
  assert.equal(accepted.discussion.at(-1).body,conclusion);
  // Normal macOS launch: no shared listener. Only the original signed conversation receives its backlog.
  for (const connection of app.clients) connection.terminate();
  http.close(); await once(http,'close');
  const queued = (await call('discuss',args({ ...question, requestKey:'offline', effort:'medium' }))).structuredContent;
  const pendingReceipt = (await call('wait',args({ id:queued.id }))).structuredContent;
  assert.equal(pendingReceipt.effort,'medium');
  assert.deepEqual(hook('UserPromptSubmit',{},other),{});
  const returned = hook('UserPromptSubmit').hookSpecificOutput.additionalContext;
  assert.ok(returned.includes(pendingReceipt.noticeId));
  assert.deepEqual(hook('UserPromptSubmit'),{});
  const background = (await call('discuss',args({ ...question, requestKey:'async' }))).structuredContent;
  const notification = JSON.parse(success(spawnSync(process.execPath,[entry,'hook'],{ env, encoding:'utf8',
    input:JSON.stringify({ hook_event_name:'PostToolUse', session_id:owner, cwd:project,
      tool_name:'mcp__codex_relay_desktop__relay_discuss', tool_response:{ structuredContent:background } }),
    timeout:8000,
  })));
  assert.ok(notification.hookSpecificOutput.additionalContext.includes(background.id));
  assert.deepEqual(hook('UserPromptSubmit'),{});
});
