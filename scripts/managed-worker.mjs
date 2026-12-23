#!/usr/bin/env node
// Stop is explicit and only applies to the matching, idle user service.
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureService, serviceName } from '../src/worker-service.mjs';
import { probeWorker, installedBuild } from '../src/runtime-health.mjs';
import { lockDirectory } from '../src/ipc.mjs';
import { prepareUpgrade } from './service-ready.mjs';

process.umask(0o077);
const root=fileURLToPath(new URL('../',import.meta.url));
const [verb, profile]=process.argv.slice(2);
const { CODEX_RELAY_DATA:data, CODEX_RELAY_SOCKET_DIR:directory }=process.env;
if (process.argv.length!==4 || !['status','start','stop'].includes(verb) || !['ag','dsh'].includes(profile) ||
    !data?.startsWith('/') || !directory?.startsWith('/'))
  throw Error('请指定 CODEX_RELAY_DATA 和 CODEX_RELAY_SOCKET_DIR 的绝对路径，并使用 status|start|stop ag|dsh。');
if (verb==='stop') {
  const expected=serviceName(profile,data,directory);
  const lock=lockDirectory(directory,'service-start.sqlite');
  if (!lock) throw Error('后台正在启动，请稍后重试。');
  let lease;
  try {
    lease=await prepareUpgrade(directory,data,expected);
    if (process.platform==='darwin')
      execFileSync('/bin/launchctl',['bootout','gui/'+process.getuid()+'/'+expected],{timeout:45000});
    else if (process.platform==='linux')
      execFileSync('/usr/bin/systemctl',['--user','stop',expected+'.service'],{timeout:45000});
    else throw Error('不支持此服务管理器。');
    for(let n=0;;n++){
      const stopped=lockDirectory(directory,'worker.lock.sqlite');
      if (stopped) { stopped.close(); break; }
      if (n>=350) throw Error('停止后台超时。');
      await delay(100);
    }
    console.log(JSON.stringify({status:'stopped',service:expected}));
  } finally { lease?.close(); lock.close(); }
  process.exitCode=0;
} else {
  const report=verb==='start' ?
    await ensureService({root,profile,data,directory,mode:'service'}) :
    await probeWorker(join(directory,'events.sock'));
  const { buildId }=installedBuild(root);
  const current=report.runtime;
  let expected;
  try { expected=serviceName(profile,data,directory); }
  catch(error) { if(error.code!=='ENOENT')throw error; }
  const matches=!!expected && current?.service===expected && buildId && buildId===current?.buildId;
  console.log(JSON.stringify({
    status:report.status ?? (matches ? 'current' : 'mismatch'),service:current?.service??null,expected:expected??null,
    installed:buildId,running:current?.buildId??null,managed:!!matches,
  }));
  if (!matches) process.exitCode=1;
}
