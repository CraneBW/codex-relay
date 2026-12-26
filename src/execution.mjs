import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateRawSync } from 'node:zlib';

const runFile = promisify(execFile);
const targetFile = fileURLToPath(new URL('./target-runner.cjs', import.meta.url));
let targetProgram;
export function executionHost(value) {
  if (value == null || value === 'local') return null;
  if (typeof value !== 'string' || value.length > 140 ||
      !/^(?:[a-z\d_][a-z\d_.-]*@)?[a-z\d_][a-z\d_.-]*$/i.test(value))
    throw Error('请选择 SSH 配置中的主机别名或 user@host。省略 host 可在本机执行。');
  return value;
}

export function remoteCwd(host, value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0'))
    throw Error(`请指定 ${host} 上的绝对工作目录。`);
  return value;
}

export function sessionTitle(title, date, dispatcher = '反重力') {
  const stamp = [date.getMonth() + 1, date.getDate(), date.getHours()].map(n => String(n).padStart(2, '0')).join('_');
  const topic = title.replace(/[\p{Cc}\s]+/gu, ' ').trim().replace(/^[-–—]+\s*/, '');
  const name = [...topic].slice(0, 30).join('').trimEnd() || '任务';
  return `${dispatcher}派出_${stamp}_${name}`;
}

export { executionLocation } from './execution-location.mjs';

export const sshCwdPrefix = 'CODEX_RELAY_CWD ';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
// An empty project-doc budget alone still imports global AGENTS.md. Start
// every app server under the isolated profile, including recovery and /goal.
let profile;
const launcher = () => profile ??= readFileSync(new URL('./isolated-codex.sh', import.meta.url), 'utf8');
export const cleanContext = Object.freeze({
  project_doc_max_bytes: 0, project_doc_fallback_filenames: [],
  'skills.include_instructions': false, 'features.skip_host_skill_discovery': true,
  'features.memories': false, 'memories.use_memories': false, 'memories.generate_memories': false,
  'features.plugins': false, 'features.hooks': false, 'features.apps': false,
  include_apps_instructions: false,
});
export const executionAppServerArgs = ['app-server', '--listen', 'stdio://',
  '-c', 'plugins.codex-relay-desktop@codex-relay-local.enabled=false',
  ...Object.entries(cleanContext).flatMap(([k,v]) => ['-c', k + '=' + JSON.stringify(v)])];
export function localCommand() {
  return { file:'/bin/sh', args:['-c',launcher(),'relay-profile',process.env.CODEX_RELAY_CODEX || 'codex',...executionAppServerArgs] };
}
const launch = () => `
if ! cd -P "$1" 2>/dev/null; then
  printf '工作目录无法进入：%s\\n' "$1" >&2
  exit 66
fi
PATH="\${PATH:+$PATH:}$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export PATH
codex=\${CODEX_RELAY_CODEX:-codex}
if ! command -v "$codex" >/dev/null 2>&1; then
  printf '目标机找不到 Codex CLI：%s\\n' "$codex" >&2
  exit 69
fi
printf '%s' '${sshCwdPrefix}'
pwd -P | base64 | tr -d '\\r\\n'
printf '\\n'
exec /bin/sh -c ${quote(launcher())} relay-profile "$codex" ${executionAppServerArgs.map(quote).join(' ')}`;

export function sshExec(host, command) {
  return { file: process.env.CODEX_RELAY_SSH || 'ssh',
    args: ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10',
      '-o', 'ServerAliveCountMax=2', '--', host, command] };
}


export function sshCommand(host, cwd) {
  return sshExec(host, `/bin/sh -c ${quote(launch())} codex-relay ${quote(cwd)}`);
}

export const targetPrefix = 'CODEX_RELAY_TARGET ';
export function targetCommand(host, cwd, id, epoch, action, targetId = '', attempt = '') {
  const args = [action, id, String(epoch), cwd, targetId, attempt,
    ...(action === 'run' ? [launcher(), ...executionAppServerArgs] : [])];
  if (!host) return {file:process.execPath, args:['--no-warnings', targetFile, ...args]};
  if (!targetProgram) {
    // The same bundled runner is sent on every lease operation. Compress it once per worker.
    const source = deflateRawSync(readFileSync(targetFile)).toString('base64');
    targetProgram = `eval(require('node:zlib').inflateRawSync(Buffer.from('${source}','base64')).toString('utf8'))`;
  }
  const shell = `
PATH="\${PATH:+$PATH:}$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export PATH
if ! command -v node >/dev/null 2>&1; then echo '目标机写租约需要 Node.js 22.13 或更新版本。' >&2; exit 69; fi
if [ "$1" = run ] && ! command -v "\${CODEX_RELAY_CODEX:-codex}" >/dev/null 2>&1; then echo '目标机找不到 Codex CLI' >&2; exit 69; fi
exec node --no-warnings -e ${quote(targetProgram)} codex-relay-target "$@"`;
  return sshExec(host, `/bin/sh -c ${quote(shell)} codex-relay ${args.map(quote).join(' ')}`);
}

async function targetControl(host, cwd, id, epoch, action, targetId, attempt) {
  const command = targetCommand(host, cwd, id, epoch, action, targetId, attempt);
  try {
    const {stdout} = await runFile(command.file, command.args, { timeout:12000, maxBuffer:65536, killSignal:'SIGKILL' });
    const line = stdout.split('\n').find(line => line.startsWith(targetPrefix));
    const answer = line && JSON.parse(line.slice(targetPrefix.length));
    if (answer?.status === 'busy') throw Error('目标机目录有写任务占用：' + answer.owner);
    if (answer?.status !== (action === 'reserve' ? 'held' : 'stopped')) throw Error('缺少目标机写锁回执。');
  } catch (error) {
    throw Error(String(error.stderr || (error.killed ? '目标机写锁请求超时。' : error.code || error.message)).trim().slice(-800));
  }
}

export const stopTarget = (task, action = 'stop') =>
  targetControl(task.host, task.executionCwd || task.cwd, task.id, task.targetEpoch, action, task.targetId, task.targetAttempt);
export const reserveTarget = (cwd, id, epoch) => targetControl(null, cwd, id, epoch, 'reserve');
export const releaseTarget = (cwd, id, epoch) => targetControl(null, cwd, id, epoch, 'release');
