import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { checkedChannel, configurePeer, membership, messages, peerCall } from '../src/peers.mjs';
import { inspectDatabase } from '../src/database-diagnostics.mjs';

function team(t) {
  const dir = mkdtempSync(join(tmpdir(),'relay-peers-'));
  let store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir,{recursive:true,force:true}); });
  const origin = randomUUID();
  const add = (name='alpha',caller=origin) => {
    const id = randomUUID();
    const task = {id,origin:caller,title:'Member',goal:'Private',cwd:dir,requestKey:randomUUID(),mode:'read',
      status:'running',kind:'execution',model:'gpt-6.2-sol',created:new Date().toISOString(),current:'Running',
      ...membership(store,caller,name),threadId:randomUUID(),turnId:randomUUID(),events:[]};
    store.persist(task);
    return task;
  };
  const client = task => {
    const responses = new Map();
    const run = {turnId:task.turnId,peers:new AbortController(),rpc:{send:({id,result}) => responses.set(id,result)}};
    const invoke = async (action,fields={},overrides={}) => {
      const id = randomUUID();
      await peerCall(store,task,run,{id,params:{threadId:task.threadId,turnId:task.turnId,tool:'relay_peer',
        callId:randomUUID(),arguments:{action,...fields},supportedResultFormat:'structuredContent',...overrides}});
      return responses.get(id);
    };
    return {invoke,close:()=>run.peers.abort()};
  };
  return {add,client, get store(){ return store; },reopen(){store.close();store=new Store(dir);} };
}

test('opt-in group scope, addressed delivery, deduplication, paging and restore',async t => {
  const f = team(t);
  const a=f.add(), b=f.add(), c=f.add(), other=f.add('alpha',randomUUID()), different=f.add('beta'), off=f.add(null);
  assert.throws(()=>checkedChannel('  '));
  assert.throws(()=>checkedChannel('x\nx'));
  assert.equal(checkedChannel(undefined),null);
  assert.equal(a.room,b.room);
  assert.notEqual(a.room,other.room);
  assert.notEqual(a.room,different.room);
  assert.equal(off.room,undefined);
  const plain = {developerInstructions:'task'};
  configurePeer(off,plain);
  assert.deepEqual(plain,{developerInstructions:'task'});
  configurePeer({...a,threadId:null},plain);
  assert.deepEqual(plain.dynamicTools.map(t=>t.name),['relay_peer']);
  const receiver = f.client(b), sender=f.client(a);
  const members = (await sender.invoke('members')).structuredContent.members;
  assert.deepEqual(new Set(members.map(m=>m.id)),new Set([a.id,b.id,c.id]));
  assert(!JSON.stringify(members).includes('Private'));
  const wait = receiver.invoke('wait',{timeoutMs:2000});
  const letter = {key:'first',text:'evidence',to:b.id};
  for (const bad of [other,different,off,a])
    assert.equal((await sender.invoke('send',{...letter,to:bad.id})).success,false);
  assert.equal((await f.client(off).invoke('members')).success,false);
  assert.equal((await sender.invoke('send',letter,{turnId:'stale'})).success,false);
  assert.equal((await sender.invoke('send',letter,{threadId:'foreign'})).success,false);
  assert.equal((await sender.invoke('send',{...letter,text:'x'.repeat(4097)})).success,false);
  const first = (await sender.invoke('send',letter)).structuredContent;
  const incoming = (await wait).structuredContent;
  assert.equal(incoming.messages.length,1);
  assert.equal(incoming.messages[0].seq,first.seq);
  assert.equal((await sender.invoke('send',letter)).structuredContent.repeated,true);
  assert.equal((await sender.invoke('send',{...letter,text:'different'})).success,false);
  assert.equal(messages(f.store,c).messages.length,0);
  assert.equal(messages(f.store,a).messages.length,0);
  assert.equal(messages(f.store,a,0,true).messages.length,1);
  for(let n=0;n<28;n++) assert.equal((await sender.invoke('send',{text:String(n)})).success,true);
  const page = messages(f.store,b,incoming.nextAfter);
  assert.equal(page.hasMore,true);
  const rest = messages(f.store,b,page.nextAfter);
  assert(!rest.hasMore);
  assert.deepEqual([...page.messages,...rest.messages].map(m=>m.text),Array.from({length:28},(_,i)=>String(i)));
  assert.equal(inspectDatabase(f.store.db).counts.peer_messages,29);
  f.reopen();
  assert.equal(messages(f.store,f.store.tasks.get(c.id)).messages[0].text,'0');
  const reopened = f.store.tasks.get(b.id);
  assert.equal(messages(f.store,reopened).messages[0].text,letter.text);
  assert.equal((await f.client(f.store.tasks.get(a.id)).invoke('send',letter)).structuredContent.seq,first.seq);
  reopened.origin = randomUUID();
  assert.throws(()=>messages(f.store,reopened));
});

test('cancelled waits drop listeners, completed groups do not leak to a reused channel',async t => {
  const f=team(t), member=f.add(), {invoke,close}=f.client(member);
  const idle=await invoke('wait',{timeoutMs:5});
  assert.equal(idle.structuredContent.timedOut,true);
  const wait=invoke('wait',{timeoutMs:10000});
  assert.equal((await invoke('wait')).success,false);
  close();
  assert.equal(await wait,undefined);
  assert.equal(f.store.changes.listenerCount('peer:'+member.room),0);
  f.store.persist({...member,status:'done'});
  const next=f.add();
  assert.notEqual(member.room,next.room);
  assert.equal(messages(f.store,next).messages.length,0);
});
