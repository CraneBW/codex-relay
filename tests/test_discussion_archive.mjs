import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { outcome } from '../src/codex.mjs';
import { discussionReply } from '../src/supervisor/discussion.mjs';
import { replyText } from '../src/discussion.mjs';
import { deliveryReceipt } from '../src/receipts.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-archive-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return dir;
}
const result = { outcome:'done', summary:'结论'.repeat(6000), evidence:'举例🌏'.repeat(18000),
  disagreement:'争议'.repeat(6000), next:'下一步'.repeat(2000) + '最末行' };
const base = { id:randomUUID(), runKey:randomUUID(), origin:randomUUID(), requestKey:'discussion-1', title:'Test',
  kind:'discussion', model:'gpt-6.3-astra', effort:'max', mode:'read', status:'done', current:'done',
  created:new Date().toISOString(), lease:false, dependsOn:[], events:[], commands:[], result };

test('discussion and execution parsing are both lossless', () => {
  const data = JSON.stringify(result);
  assert.deepEqual(outcome(data,'discussion'), result);
  const execution = outcome(data,'execution');
  assert.deepEqual(execution,result);
  assert.equal(outcome('broken json','discussion'),null);
});

test('full replies survive follow-ups, reopening, and preview delivery, and expire with the task', t => {
  const dir = fixture(t);
  let store = new Store(dir);
  const task = { ...base, cwd:dir };
  const original = discussionReply(task,result);
  store.persist(task,false,original);
  const next = { ...task, runKey:randomUUID(), result:{ ...result, next:'新一轮' } };
  store.persist(next,false,discussionReply(next,next.result));
  store.close();
  const files = join(dir,'discussion-replies');
  assert.equal(readdirSync(files).length,2);
  store = new Store(dir);
  try {
    const restored = store.tasks.get(task.id);
    const first = store.replyPage(restored,original.key,0);
    const latest = store.replyPage(restored);
    assert.notEqual(first.replyFile,latest.replyFile);
    assert.equal(readFileSync(first.replyFile,'utf8'),replyText(result));
    const detail = store.view(restored,true,{include:[]});
    assert.equal(detail.result.next,'新一轮');
    const batch = deliveryReceipt('inspect',{ items:[{}] },{tasks:[{ task:detail }]});
    assert.equal(batch.tasks[0].task.result.previewOnly,true);
    assert.equal(deliveryReceipt('inspect',{include:['full']},detail),detail);
    assert.equal(store.view(restored,true).discussion[0].body,original.text);
    assert.equal(store.prune(1, Date.now() + 3*86400000),1);
    assert.deepEqual(readdirSync(files),[]);
  } finally { store.close(); }
});

test('failed export leaves full text available from SQLite and rollback publishes no file', t => {
  const dir = fixture(t);
  const store = new Store(dir);
  const blocked = { ...base, status:'blocked', cwd:dir, result:{ ...result, outcome:'blocked' } };
  const reply = discussionReply(blocked,blocked.result);
  const target = join(dir,'discussion-replies');
  try {
    store.db.exec("CREATE TRIGGER reject_save BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT,'rollback'); END");
    assert.throws(()=>store.persist(blocked,false,reply), /rollback/);
    assert.equal(existsSync(target),false);
    store.db.exec('DROP TRIGGER reject_save');
    writeFileSync(target,'collision');
    store.persist(blocked,false,reply);
    const view = deliveryReceipt('inspect',{},store.view(blocked,true,{ include:[] }));
    assert.equal(view.result.replyFile,null);
    assert.match(view.result.readFull,/replyOffset/);
    assert.ok(store.replyPage(blocked,reply.key,reply.text.length - 10).text.endsWith('最末行'));
    assert.equal(readFileSync(target,'utf8'),'collision');
  } finally { store.close(); }
});

test('offline export reads only marked discussion responses and refuses to overwrite', t => {
  const dir = fixture(t);
  const sessions = join(dir,'sessions','2026');
  mkdirSync(sessions,{recursive:true});
  const thread = randomUUID();
  const input = join(sessions,'rollout-fixture-' + thread + '.jsonl');
  const output = join(dir,'result.md');
  const message = (role, text) => JSON.stringify({type:'response_item',payload:{type:'message',role,
    content:[{type:role === 'assistant' ? 'output_text' : 'input_text',text}]}});
  writeFileSync(input,[message('assistant',JSON.stringify({...result,summary:'unrelated'})),
    message('user','[codex-relay:' + randomUUID() + ']\nfixture'),message('assistant',JSON.stringify(result)),
    message('user','[codex-relay:' + randomUUID() + ']\nagain'),message('assistant',JSON.stringify({...result,next:'more'})),
    '{"type":'].join('\n'));
  const run = () => spawnSync('python3',['scripts/export-discussion.py',thread,'-o',output],
    { encoding:'utf8',env:{ ...process.env,CODEX_HOME:dir } });
  const exported = run();
  assert.equal(exported.status,0,exported.stderr);
  const text = readFileSync(output,'utf8');
  assert.ok(text.includes(result.evidence) && text.includes('最末行') && text.includes('more'));
  assert.ok(!text.includes('unrelated'));
  assert.equal(statSync(output).mode & 0o777,0o600);
  assert.notEqual(run().status,0);
});

test('execution archives survive resume, pagination and restart without losing evidence', t => {
  const dir = fixture(t);
  let store = new Store(dir);
  const first = { ...base, cwd:dir, kind:'execution', status:'review',
    result:{ outcome:'done', summary:'摘要', evidence:'文'.repeat(21000)+'尾部🌰', next:'完成' } };
  const expected = replyText(first.result);
  store.persist(first);
  const { result:preview } = deliveryReceipt('inspect',{},store.view(first,true,{include:[]}));
  assert.equal(preview.previewOnly,true);
  assert.equal(readFileSync(preview.replyFile,'utf8'),expected);
  store.persist({ ...first, runKey:randomUUID(), result:null, status:'queued' });
  store.close();
  store = new Store(dir);
  try {
    let offset = 0, text = '';
    do {
      const page = store.replyPage(store.tasks.get(first.id),preview.replyKey,offset);
      text += page.text; offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(text,expected);
  } finally { store.close(); }
});
