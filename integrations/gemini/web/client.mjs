// Runs in a trusted extension background context. The transport, tab binding
// and project picker belong to the embedding extension, never to page content.
export const protocolVersion=1;
export const newKey=()=> 'rw-'+globalThis.crypto.randomUUID();

export function createRelayClient(exchange) {
  if (typeof exchange!=='function') throw TypeError('Supply a bound transport');
  async function call(action,params={}) {
    const id=globalThis.crypto.randomUUID();
    const reply=await exchange({v:protocolVersion,id,action,params});
    if (reply?.v!==protocolVersion || reply.id!==id) throw Error('Wrong Relay response');
    if (reply.ok!==true) throw Object.assign(Error('Relay request rejected'),{code:reply.error});
    return reply.result;
  }
  return Object.freeze({
    hello:()=>call('hello'),
    dispatch:(key,task)=>call('dispatch',{...task,key}),
    messages:(key,after=0)=>call('messages',{key,after}),
    watch:key=>call('watch',{key}),
    pending:(cursor=0)=>call('pending',{cursor}),
    ack:(key,notice)=>call('ack',{key,notice}),
    read:(key,replyKey,offset=0)=>call('read',{key,replyKey,offset}),
    files:(key,filesKey,offset=0)=>call('files',{key,filesKey,offset}),
    recover:(key,notice)=>call('recover',{key,notice}),
    askUser:(key,notice,text)=>call('ask_user',{key,notice,text}),
    followup:(key,notice,text)=>call('followup',{key,notice,text}),
    accept:(key,notice,text)=>call('accept',{key,notice,text}),
  });
}
