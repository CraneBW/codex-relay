#!/usr/bin/env node
// Build an independent, user-private adapter payload. Never install into a live
// home, carry over grants, or mix its release with the plugin's runtime hashes.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, statSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { targets } from '../../scripts/gemini-payload.mjs';
import { geminiContract } from '../../src/task-contract.mjs';
import { protocol } from '../../src/protocol.mjs';
import { installedBuild } from '../../src/runtime-health.mjs';

const base=dirname(fileURLToPath(import.meta.url));
const root=resolve(base,'../..');
const { buildId }=installedBuild(root);
if (![3,4].includes(process.argv.length) || !buildId) throw Error('请先构建 Relay，再指定一个新目录和可选的本机配置文件。');
process.umask(0o077);
// Profile fields are selected by the local installer. A task never changes
// them. Only literal aliases with no shell, regex or template syntax are used
// for in-place token substitution.
const profile=JSON.parse(readFileSync(process.argv[3] || join(base,'profile.json'),'utf8'));
const relative=v=>typeof v==='string' && v.split('/').every(x=>x && x!=='.' && x!=='..' && !/[\0\r\n\\]/.test(x));
const envMap=obj=>obj && Object.getPrototypeOf(obj)===Object.prototype &&
  Object.entries(obj).every(([key,value])=>/^[A-Z][A-Z_0-9]*$/.test(key) && typeof value==='string' && !value.includes('\0'));
if (!/^[a-z][a-z0-9-]{0,31}$/.test(profile.name) || profile.name==='demo' ||
    !/^[a-zA-Z0-9_-]{0,32}$/.test(profile.volume) || !/^[a-z0-9-]{1,30}$/.test(profile.tempPrefix) ||
    ![profile.demo,profile.root,profile.marker].every(relative) ||
    profile.target!=='.' && !relative(profile.target) || !Array.isArray(profile.readOnlyTools) ||
    !profile.readOnlyTools.every(v=>typeof v==='string' && v.startsWith('/') && relative(v.slice(1))) ||
    !envMap(profile.environment) || !envMap(profile.assets) || !Object.values(profile.assets).every(relative) ||
    typeof profile.instructions!=='string') throw Error('请检查离线项目的本机配置。');
const dir=resolve(process.argv[2]);
mkdirSync(dir,{mode:0o700});
const manifest={ format:1, buildId, protocol, files:{} };
function emit(name, data, mode=0o600) {
  const path=join(dir,name);
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  writeFileSync(path,data,{mode,flag:'wx'});
  manifest.files[name]={sha256:createHash('sha256').update(data).digest('hex'),mode:statSync(path).mode&0o777};
}
const copy=(dest,src=dest)=>{
  const path=join(base,src);
  if(!lstatSync(path).isFile()) throw Error(src);
  const executable=/\/(?:notify\.py|mac-relay-scan\.py|sd_agent\.py|relay-worker\.sh|bridge\.py)$/.test(dest);
  const source=readFileSync(path,'utf8').replaceAll('__OFFLINE_ALIAS__',profile.name)
    .replaceAll('__VOLUME_ALIAS__',profile.volume || '(?!)');
  emit(dest,source,executable?0o700:0o600);
};
const json=value=>JSON.stringify(value,null,2)+'\n';
for (const [role, files] of Object.entries(targets)){
  for (const file of files) copy(role+'/'+file);
  emit(role+'/relay_contract.json',json(geminiContract));
  if(['bridge','mac'].includes(role)) emit(role+'/profile.json',json(profile));
  if (role!=='mac') {
    for (const name of role==='web'?['relay_client.py']:['media_files.py','relay_client.py']) copy(role+'/'+name,'shared/'+name);
  }
}
copy('mac/bridge.py','bridge/bridge.py');
copy('web/README.md','../../docs/gemini-web.md');
// Tasks can be the only folder visible to the Mac Gemini sandbox.
emit('mac/Tasks/relay_contract.json',json(geminiContract));
copy('upgrade.py');
copy('README.md');
writeFileSync(join(dir,'manifest.json'),json(manifest),{mode:0o600,flag:'wx'});
console.log(JSON.stringify({buildId,protocol:protocol.max,files:Object.keys(manifest.files).length}));
