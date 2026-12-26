// The host owns the notice transport. A user service manager owns execution.
// No command, task path, thread, or host credentials become service arguments.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { signPayload } from './context-proof.mjs';
import { lockDirectory, prepareSocketDirectory } from './ipc.mjs';
import { installedBuild, probeWorker } from './runtime-health.mjs';
import { WorkerClient } from './worker-client.mjs';
import { serviceNode } from './service-node.mjs';

const pass = ['HOME','USER','LOGNAME','PATH','SHELL','LANG','LC_ALL','LC_CTYPE','TMPDIR','SSH_AUTH_SOCK',
  'XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','CODEX_HOME','CODEX_RELAY_CODEX','CODEX_RELAY_SSH',
  'CODEX_RELAY_HUB','CODEX_RELAY_TARGET_DATA','CODEX_RELAY_TEMPLATES','CODEX_RELAY_REVIEW_PROMPT','CODEX_RELAY_MAX_CONCURRENT',
  'CODEX_RELAY_HANDOFF_LEASE_MS','CODEX_RELAY_HANDOFF_MAX_REMINDERS','CODEX_RELAY_HANDOFF_REMINDER_MS',
  'CODEX_RELAY_NOTICE_MAX_ATTEMPTS','CODEX_RELAY_RETENTION_DAYS','CODEX_RELAY_COMMAND_IDLE_MS','CODEX_RELAY_TURN_IDLE_MS'];

export function serviceEnvironment(profile, data, directory, env = process.env) {
  const vars = Object.fromEntries(pass.filter(k => env[k] != null).map(k => [k, env[k]]));
  return { ...vars, CODEX_RELAY_DATA:data, CODEX_RELAY_SOCKET_DIR:directory, CODEX_RELAY_SERVICE:profile,
    CODEX_RELAY_JOB_SCOPES:process.platform === 'linux' && env.CODEX_RELAY_JOB_SCOPES !== '0' ? '1' : '0' };
}

export function serviceName(profile, data, directory) {
  if (profile !== 'ag' && profile !== 'dsh') throw Error('未知 Relay 服务类型。');
  const scope = createHash('sha256').update(JSON.stringify([realpathSync(data), realpathSync(directory)]))
    .digest('hex').slice(0, 20);
  return 'local.codex-relay.' + profile + '.' + scope;
}

// A stalled user service manager must not pause the host's event loop.
function run(file, args, {input, ...options}={}) {
  return new Promise(resolve=>{
    const child=execFile(file,args,{encoding:'utf8',timeout:12000,...options},(error,stdout,stderr)=>{
      resolve({stdout,stderr,error,signal:error?.signal,status:error ? error.code ?? 1 : 0});
    });
    child.stdin?.on('error',()=>{}); // the exit status reports an early close
    child.stdin?.end(input);
  });
}

async function start({ root, profile, data, directory, name }) {
  const env = serviceEnvironment(profile, data, directory);
  const entry = join(realpathSync(root), 'sidecars', 'events', 'worker.mjs');
  const command = [serviceNode, '--disable-warning=ExperimentalWarning', entry];
  if (process.platform === 'darwin') {
    const domain = 'gui/' + process.getuid();
    const ctl = '/bin/launchctl', target = domain + '/' + name;
    // Never kickstart -k. An existing worker may be recovering a write lease.
    if ((await run(ctl, ['print', target])).status === 0) return run(ctl, ['kickstart', target]);
    const plist = join(directory, name + '.plist');
    const spec = { Label:name, ProgramArguments:command, EnvironmentVariables:env,
      WorkingDirectory:data, StandardErrorPath:join(data, 'worker.log'),
      RunAtLoad:true, KeepAlive:{ SuccessfulExit:false }, ThrottleInterval:4, ExitTimeOut:35 };
    const converted = await run('/usr/bin/plutil', ['-convert','xml1','-o','-','--','-'], { input:JSON.stringify(spec) });
    if (converted.status !== 0) return converted;
    const temp = plist + '.' + process.pid;
    writeFileSync(temp, converted.stdout, { mode:0o600, flag:'wx' });
    renameSync(temp, plist);
    return run(ctl, ['bootstrap', domain, plist]);
  }
  if (process.platform === 'linux') {
    const unit = name + '.service';
    const state=await run('/usr/bin/systemctl',['--user','show','--property=ActiveState','--value',unit]);
    if (['active','activating','reloading'].includes(state.stdout.trim())) return { status:0 };
    return run('/usr/bin/systemd-run', ['--user','--quiet','--collect','--unit=' + unit,
      '--property=Type=exec','--property=Restart=on-failure','--property=RestartSec=3',
      '--property=KillMode=mixed','--property=TimeoutStopSec=35','--expand-environment=no',
      '--working-directory=' + data,...Object.keys(env).map(k => '--setenv=' + k),'--',...command],
    { env:{ ...process.env, ...env } });
  }
  return { status:1, stderr:'当前平台没有可用的用户服务管理器。' };
}

export function hostMode(automatic) {
  const mode = process.env.CODEX_RELAY_HOST_MODE || 'auto';
  if (!['auto','inline','service'].includes(mode)) throw Error('CODEX_RELAY_HOST_MODE 须为 auto、inline 或 service。');
  return mode === 'auto' && !automatic ? 'inline' : mode;
}

export async function ensureService({ root, profile, data, directory, signal, mode, warn = console.error }) {
  if (mode === 'inline') return null;
  prepareSocketDirectory(directory);
  mkdirSync(data, { recursive:true, mode:0o700 });
  const name = serviceName(profile, data, directory), socket = join(directory, 'events.sock');
  const { buildId } = installedBuild(root);
  if (!buildId) throw Error('请先构建 Relay 运行文件。');
  const deadline = Date.now() + 35000;
  let lock, starting = false;
  try {
    do {
      signal?.throwIfAborted();
      const observed = await probeWorker(socket, signal);
      signal?.throwIfAborted();
      if (observed.runtime) {
        if (observed.runtime.buildId !== buildId) throw Error('运行中的 Relay 与安装构建不同。请先排空任务并切换后台。');
        if (observed.runtime.service && observed.runtime.service !== name)
          throw Error('此地址已连接另一任务库，请核对后台目录。');
        if (!observed.runtime.service) {
          if (mode === 'service') throw Error('此地址由非托管 Relay 占用，请先排空并切换。');
          warn('[codex-relay] 保留当前 worker，尚未切换为独立服务。');
        }
        return observed;
      }
      if (observed.status !== 'offline') throw Error(observed.detail || '当前运行版本不支持服务接管。');
      if (!starting && (lock = lockDirectory(directory, 'service-start.sqlite'))) {
        const r = await start({ root, profile, data, directory, name });
        if (r.status !== 0) {
          const reason = String(r.stderr?.trim() || r.error?.code || 'exit ' + r.status).slice(0, 360);
          if (mode === 'service' || r.signal || r.error?.code === 'ETIMEDOUT')
            throw Error('无法确认独立后台启动情况。' + reason);
          warn('[codex-relay] 服务管理器不可用，退回宿主内运行。' + reason);
          return null;
        }
        starting = true;
      }
      await delay(80, undefined, { signal });
    } while (Date.now() < deadline);
    throw Error('等待独立 Relay 超时，请检查 ' + name + '。');
  } finally { lock?.close(); }
}

export async function announceRoute(directory, route, signal) {
  const client = new WorkerClient(join(directory, 'events.sock'));
  try {
    const hostProof = signPayload(join(directory, 'context.key'), ['route-ready', route]);
    return await client.request('routeReady', { replyRoute:route, hostProof }, signal);
  } finally { client.close(); }
}
