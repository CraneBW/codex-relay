import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import vm from 'node:vm';

import { geminiContract, terminalLimits } from '../src/task-contract.mjs';
import { patchGuide, receiverGuide, resumeGuide } from '../src/prompt-scope.mjs';
import { payload } from '../scripts/gemini-payload.mjs';

const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
const sources=['rules/AGENTS.md','skills/codex-playbook/SKILL.md','src/discussion-review.md'];
test('host and receiver instructions cover control boundaries, full pages and interrupted writes',()=>{
  for (const text of [...sources.map(read),receiverGuide+patchGuide+resumeGuide]) {
    for(const word of [geminiContract.limits.followup,terminalLimits.accept,'replyKey','filesKey',
        'nextOffset','reconciliation','expectedNotice','diffReplyKey']){
      assert.ok(text.includes(String(word)),String(word));
    }
  }
  for(const n of ['arch/GEMINI.md','arch/README.md','mac/Tasks/manual.md','mac/Tasks/receipts.md',
    'mac/Relay.skill','mac/Relay.html','mac/workspace.md','examples/relay-dev/check.mjs','examples/relay-dev/host.py']) {
    assert.ok(payload.includes(n),n);
    assert.ok(read('integrations/gemini/'+n).length>200,n);
  }
  for (const guide of ['README.md','README.en.md','integrations/gemini/README.md','integrations/gemini/mac/workspace.md'])
    assert.ok(read(guide).includes('arch-relay-sd'),guide);
  const skill=read('integrations/gemini/mac/Relay.skill');
  assert.match(skill,/start --project __OFFLINE_ALIAS__ -- '/);
  assert.doesNotMatch(skill,/start --project \S+ --write/);
  for (const text of [skill,read('integrations/gemini/arch/GEMINI.md'),read('docs/gemini-web.md')]) {
    for(const value of [geminiContract.limits.dispatch,geminiContract.limits.accept,
      'filesKey','replyKey','reconciliation','nextOffset','noticeId','followup','accept','ask_user']){
      assert.ok(text.includes(String(value)),String(value));
    }
  }
});

test('optional Mac handoff page respects the exact UTF-16 boundary, quotes text and requires fresh write intent',()=>{
  const html=read('integrations/gemini/mac/Relay.html').replaceAll('__OFFLINE_ALIAS__','sample');
  const source=html.match(/<script>([\s\S]+?)<\/script>/)[1];
  const elements=Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([,k])=>[k,{value:''}]));
  const {project,goal,allow,preview,copy,key}=elements;
  project.value='sample';
  vm.runInNewContext(source,{crypto:{getRandomValues:b=>randomBytes(b.length)},
    document:{getElementById:k=>elements[k]}});
  assert.match(key.textContent,/^rm-[0-9a-f]{24}$/);
  assert.equal(copy.disabled,true);
  const line=()=>preview.value.split('\n').find(x=>x.startsWith('python3 '));
  goal.value='📘'.repeat(terminalLimits.dispatch/2);
  goal.oninput();
  assert.equal(copy.disabled,false);
  assert.ok(!line().includes('--write'));
  goal.value+='a';
  goal.oninput();
  assert.equal(copy.disabled,true);
  assert.equal(preview.value,'');
  goal.value="Sam's report\nline 2";
  goal.oninput();
  allow.checked=true;
  allow.onchange();
  assert.ok(line().includes('--write'));
  const command=preview.value.slice(preview.value.indexOf('python3 '),preview.value.indexOf('\n收到 submitted'));
  const parsed=spawnSync('python3',['-I','-B','-c','import shlex,sys;print(shlex.split(sys.stdin.read())[-1],end="")'],
                        {input:command,encoding:'utf8'});
  assert.equal(parsed.status,0,parsed.stderr);
  assert.equal(parsed.stdout,goal.value);
  goal.oninput();
  assert.equal(allow.checked,false);
  const prior=key.textContent;
  project.value='demo';
  project.onchange();
  assert.equal(allow.disabled,true);
  assert.notEqual(key.textContent,prior);
  assert.ok(line().includes('--project demo -- ') && !line().includes('--write'));
  assert.ok(preview.value.includes('relay-bind-'+key.textContent+'.txt'));
});
