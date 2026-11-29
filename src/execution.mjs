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

export function sessionTitle(title, date) {
  const stamp = [date.getMonth() + 1, date.getDate(), date.getHours()].map(n => String(n).padStart(2, '0')).join('_');
  const topic = title.replace(/[\p{Cc}\s]+/gu, ' ').trim().replace(/^[-–—]+\s*/, '');
  const name = [...topic].slice(0, 30).join('').trimEnd() || '任务';
  return `反重力派出_${stamp}_${name}`;
}

export const executionLocation = task => `${task.host ? task.host + ':' : ''}${task.executionCwd || task.cwd}`;

export const sshCwdPrefix = 'CODEX_RELAY_CWD ';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const launch = `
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
exec "$codex" app-server --listen stdio://`;

export function sshCommand(host, cwd) {
  return { file: process.env.CODEX_RELAY_SSH || 'ssh',
    args: ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10',
      '-o', 'ServerAliveCountMax=2', '--', host, `/bin/sh -c ${quote(launch)} codex-relay ${quote(cwd)}`] };
}
