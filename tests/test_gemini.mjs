import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { createRelayClient, newKey, protocolVersion } from '../integrations/gemini/web/client.mjs';

test('web client binds response IDs and versions, and never acks or accepts implicitly', async () => {
  const history=[];
  const client=createRelayClient(async x=>{
    history.push(x);
    return {id:x.id,v:x.v,ok:true,result:{received:x.action}};
  });
  const key=newKey(),event=randomUUID();
  assert.match(key,/^rw-[a-f0-9-]{36}$/);
  await client.hello();
  await client.dispatch(key,{text:'read fixture'});
  await client.pending();
  await client.watch(key);
  await client.files(key,event);
  await client.read(key,'abc/reply',22);
  await client.ack(key,event);
  await client.recover(key,event);
  await client.askUser(key,event,'question');
  await client.followup(key,event,'response');
  await client.accept(key,event,'verified');
  assert.deepEqual(history.map(x=>x.action),['hello','dispatch','pending','watch','files','read',
    'ack','recover','ask_user','followup','accept']);
  assert.equal(history[1].params.key,key);
  assert(history.every(x=>x.v===protocolVersion));
  assert.equal(new Set(history.map(x=>x.id)).size,history.length);
  for(const wrong of [{v:0},{id:randomUUID()},{ok:false,error:'unavailable'}]){
    const bad=createRelayClient(async x=>({id:x.id,v:x.v,ok:true,...wrong}));
    await assert.rejects(bad.pending());
  }
});

const script=readFileSync(new URL('../integrations/gemini/arch/relay-wake.js', import.meta.url),'utf8');
const route='/app/fixture_01';
function browser({events=[],storage=new Map(),path=route,history=[],confirm=true}={}) {
  let now=300000, timer, cleanup;
  const sent=[], listeners=new Map();
  const visible={ getClientRects:()=>[{}], closest:()=>null, getAttribute:()=>null, contains:()=>true };
  const editor={...visible, innerText:'',focus(){}, getBoundingClientRect:()=>({width:300})};
  const btn={...visible,click(){
    sent.push(editor.innerText);
    if (confirm) history.push(editor.innerText);
    editor.innerText='';
  }};
  const doc={
    hidden:false,
    querySelectorAll:s=>s==='user-query'?history.map(textContent=>({textContent})):
      s.startsWith('rich-textarea')?[editor]:s.includes('button.send-button')?[btn]:[],
    querySelector:()=>null,
    createRange:()=>({selectNodeContents(){},collapse(){}}),
    execCommand:(cmd,_,value)=>{assert.equal(cmd,'insertText');editor.innerText+=value;return true},
    addEventListener:(name,fn)=>{if(!listeners.has(name))listeners.set(name,[]);listeners.get(name).push(fn)},
    removeEventListener(){},
  };
  const location={origin:'https://gemini.google.com',pathname:path};
  const context={location,document:doc,crypto:{randomUUID},Date:{now:()=>now},
    localStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),
      removeItem:key=>storage.delete(key)},
    navigator:{locks:{request:async (_name,_o,fn)=>fn(true)}},
    setInterval:fn=>{timer=fn;return 1},clearInterval(){},setTimeout:fn=>queueMicrotask(fn),
    getSelection:()=>({removeAllRanges(){},addRange(){}}),geminiUserscript:{onCleanup:fn=>{cleanup=fn}},
    console:{log(){},warn(...e){throw Error(String(e))}}};
  vm.runInNewContext(script.replace('/*RELAY_EVENTS*/[]',JSON.stringify(events)),context);
  return {editor,sent,location,cleanup,async tick(){now+=5000; await timer()},
    async sendText(text,opts={}) {
      editor.innerText=text;
      const event={type:'keydown',key:'Enter',target:editor,preventDefault(){},stopImmediatePropagation(){},...opts};
      for (const f of listeners.get('keydown'))f(event);
      await turn();
    }};
}

test('Gemini dispatch and direct media intent respect questions, opt-out, IME and draft changes',async()=>{
  const page=browser();
  for(const text of ['派单了吗？','不要派单，解释这个错误','怎么派单','派单功能有问题','别给我派单','只读本地文件']){
    await page.sendText(text);
    assert.equal(page.editor.innerText,text);
  }
  await page.sendText('派单，看代码',{isComposing:true});
  await page.sendText('派单，看代码',{shiftKey:true});
  assert.equal(page.sent.length,0);
  await page.sendText('派单，检查日志');
  const key=page.sent[0].match(/gw-[a-f0-9-]{36}/)[0];
  assert(page.sent[0].includes('.'+key+'.read'));
  assert.match(page.sent[0],/readPages/);
  await page.sendText('不要派单，看看 SD 卡有哪些文件');
  assert.match(page.sent[1],/arch_media/);
  assert(!page.sent[1].includes('gw-'));
  page.cleanup();
});

test('Gemini event goes only to its original chat and survives reload between click and confirmation',async()=>{
  const key='gw-'+randomUUID(),event=randomUUID(),task=randomUUID();
  const events=[{key,event,task,state:'review'}],history=['Relay '+key],storage=new Map();
  const idle=browser({storage,history});
  await idle.tick();
  assert.equal(idle.sent.length,0);
  idle.cleanup();
  const wrong=browser({events,storage,history,path:'/app/another_02'});
  await wrong.tick();
  assert.equal(wrong.sent.length,0);
  const page=browser({events,storage,history,confirm:false});
  page.editor.innerText='draft';
  await page.tick();
  assert.equal(page.editor.innerText,'draft');
  assert.equal(page.sent.length,0);
  page.editor.innerText='';
  await page.tick();
  assert.equal(page.sent.length,1);
  assert(page.sent[0].includes('Relay#'+event) && page.sent[0].includes('reconciliation'));
  page.cleanup();
  const reopened=browser({events,storage,history});
  await reopened.tick();
  assert.equal(reopened.sent.length,0);
  history.push(page.sent[0]);
  await reopened.tick();
  assert.equal(storage.get('relay-wake/v1/sent/'+event),route);
  assert.equal(reopened.sent.length,0);
});
