// Off-line harness for the same worker and reply transport as production.
import {appendFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {join,basename} from 'node:path';
const root=process.env.RELAY_LAB;
if(root!==process.env.HOME || !basename(root).startsWith("relaylab-") || !existsSync(join(root,'fixture.flag')))throw Error('sandbox');
const src = name => import(pathToFileURL(join(process.cwd(),'src',name+'.mjs')));
const [op,options]=process.argv.slice(2);
const args=JSON.parse(options);
const {socketDir,socketPath}=await src('paths');
const suffix=createHash('sha256').update(join(root,'.dsh/codex-relay')).digest('hex').slice(0,16);
if(!socketDir.startsWith(root+'/') && socketDir!=='/tmp/codex-relay-dsh-'+process.getuid()+'-'+suffix)
 throw Error('endpoint');
if(op==='adapter'){
 const {startNoticeSender}=await src('notice-transport');
 const close=await startNoticeSender(args.replyRoute,{directory:socketDir,deliver:async(target,message)=>{
  appendFileSync(join(root,'trace'),JSON.stringify({k:'delivered',target,message,ts:Number(process.hrtime.bigint()/1000000n)})+'\n');
 }});
 process.once('SIGTERM',async()=>{await close();process.exit(0)});
 const {announceRoute}=await src('worker-service');
 await announceRoute(socketDir,args.replyRoute);
 console.log('ready');
}else{
 const {WorkerClient}=await src('worker-client');
 const {sign}=await src('context');
 const client=new WorkerClient(socketPath);
 try {
  const hostProof=sign(args.origin,args.roots,args.replyRoute);
  const response=await client.request(op,{...args,hostProof});
  console.log(JSON.stringify(op==='health'?response:{id:response.id,status:response.status}));
 }finally{client.close()}
}
