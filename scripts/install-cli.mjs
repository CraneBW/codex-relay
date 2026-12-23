import { bootstrapAgent, prepareUpgrade, waitForWorker } from './service-ready.mjs';
import { localEndpoint } from '../src/local-endpoint.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageRuntime } from './service-runtime.mjs';
import { serviceNode as node } from '../src/service-node.mjs';
import { parseArgs } from 'node:util';

process.umask(0o077);
const { values } = parseArgs({ options:{ bin:{type:'string'}, codex:{type:'string'} } });
const home = homedir(), mac = process.platform === 'darwin';
const category = 'codex-relay-cli';
const directory = join(home,'.local','state',category);
const bin = resolve(values.bin || join(home,'.local','bin'));
const command = join(bin,'relay');
const marker = '# codex-relay terminal launcher';
if (lstatSync(command,{throwIfNoEntry:false}) && (!lstatSync(command).isFile() || !readFileSync(command,'utf8').startsWith('#!/bin/sh\n'+marker+'\n')))
  throw Error('已有同名命令，请用 --bin 指定其他目录。');
const codex = values.codex ? resolve(values.codex) : execFileSync('/bin/sh',['-c','command -v codex'],{encoding:'utf8'}).trim();
if (!existsSync(codex)) throw Error('请用 --codex 指定已安装的 Codex CLI。');
const { root,buildId } = stageRuntime(fileURLToPath(new URL('../',import.meta.url)));
const script = join(root,'scripts','relay.mjs');
for (const dir of [directory,bin]) mkdirSync(dir,{recursive:true,mode:0o700});
const path = [...new Set([dirname(node),dirname(codex),bin,join(home,'.local/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'])].join(':');
const serviceEnv = { PATH:path, CODEX_RELAY_CODEX:codex,
  ...(!mac && { CODEX_RELAY_JOB_SCOPES:process.env.CODEX_RELAY_JOB_SCOPES === '0' ? '0' : '1' }) };
const args = [node,'--disable-warning=ExperimentalWarning',script,'--worker'];
function atomic(file, body, mode=0o600) {
  const temp = file + '.' + process.pid;
  writeFileSync(temp,body,{mode,flag:'wx'});
  renameSync(temp,file);
}
const upgrade = await prepareUpgrade(localEndpoint('cli',directory),directory);
try {
  if (mac) {
    const domain = 'gui/' + process.getuid(), label = 'local.' + category;
    const agent = join(home,'Library','LaunchAgents',label+'.plist');
    mkdirSync(dirname(agent),{recursive:true});
    const spec = {Label:label,ProgramArguments:args,EnvironmentVariables:serviceEnv,WorkingDirectory:directory,
      StandardErrorPath:join(directory,'worker.log'),RunAtLoad:true,KeepAlive:{SuccessfulExit:false},ExitTimeOut:30};
    const xml = execFileSync('/usr/bin/plutil',['-convert','xml1','-o','-','--','-'],{input:JSON.stringify(spec)});
    const ctl = (...a) => execFileSync('/bin/launchctl',a,{stdio:'inherit'});
    upgrade?.check();
    if (spawnSync('/bin/launchctl',['print',domain+'/'+label],{stdio:'ignore'}).status===0)
      ctl('bootout',domain+'/'+label);
    atomic(agent,xml);
    await bootstrapAgent(domain,agent);
  } else if (process.platform==='linux') {
    const unit = category + '.service';
    const path = join(process.env.XDG_CONFIG_HOME || join(home,'.config'),'systemd','user',unit);
    const quote = a => JSON.stringify(a.replaceAll('%','%%'));
    mkdirSync(dirname(path),{recursive:true});
    atomic(path,['[Unit]','Description=Codex Relay terminal inbox','[Service]','Type=simple',
      'WorkingDirectory='+directory.replaceAll('%','%%'),
      ...Object.entries(serviceEnv).map(([k,v])=>'Environment='+quote(k+'='+v)),
      'ExecStart='+args.map(a=>quote(a.replaceAll('$','$$$$'))).join(' '),
      'Restart=on-failure','RestartSec=3','KillMode=mixed','TimeoutStopSec=30','[Install]','WantedBy=default.target',''].join('\n'));
    upgrade?.check();
    for (const a of [['daemon-reload'],['enable',unit],['restart',unit]]) execFileSync('systemctl',['--user',...a],{stdio:'inherit'});
  } else throw Error('支持 macOS 和 Linux。');
} finally { upgrade?.close(); }
await waitForWorker(join(localEndpoint('cli', directory), 'events.sock'), buildId);
const quote = a => "'" + a.replaceAll("'", "'\\''") + "'";
atomic(command,'#!/bin/sh\n'+marker+'\nexec '+args.slice(0,-1).map(quote).join(' ')+' "$@"\n',0o700);
console.log('已安装',command);
