import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { verifiedPayload } from './dist-status.mjs';

const { values } = parseArgs({ options:{ codex:{ type:'string', default:'codex' }, panel:{ type:'boolean' },
  'plugin-only':{ type:'boolean' }, community:{ type:'boolean' } } });
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const { version, buildId } = verifiedPayload(root);
const profile = realpathSync(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')));
const marketplace = join(profile, 'codex-relay-marketplace');
const packageName = 'codex-relay-desktop';
const marketName = 'codex-relay-local';
const plugin = join(marketplace, 'plugins', packageName);
const node = process.execPath;
const launcher = join(root, 'scripts', 'codex-desktop.mjs');
const shQuote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const shellCommand = ['env', 'CODEX_HOME=' + profile, ...(values.community ? ['CODEX_RELAY_NEEDS_DESKTOP=1'] : []),
  node, launcher, 'hook'].map(shQuote).join(' ');
const serviceName = packageName + '-' + createHash('sha256').update(profile).digest('hex').slice(0, 12) + '.service';
const env = { ...process.env, CODEX_HOME:profile };
const codex = (...args) => execFileSync(values.codex, args, { env, stdio:'inherit' });
const system = (...args) => execFileSync('systemctl', ['--user', ...args], { stdio:'inherit' });
const writeJSON = (path, data) => {
  mkdirSync(dirname(path), { recursive:true, mode:0o700 });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode:0o600 });
};
const config = join(profile, 'config.toml');
if (existsSync(config)) {
  const backup = join(profile, basename(config) + '.before-relay-desktop-' + Date.now());
  cpSync(config, backup, { errorOnExist:true, force:false });
  console.log('Codex 配置备份 ' + backup);
}
const event = matcher => [{ ...(matcher ? { matcher } : {}), hooks:[{ type:'command', command:shellCommand, timeout:5 }] }];
writeJSON(join(marketplace, '.agents', 'plugins', 'marketplace.json'), { name:marketName,
  interface:{ displayName:'Codex Relay 本机插件' },
  plugins:[{ name:packageName, source:{ source:'local', path:'./plugins/' + packageName } }],
});
writeJSON(join(plugin, '.codex-plugin', 'plugin.json'), {
  name:packageName, version:version + '+' + buildId.slice(0, 12),
  description:'从 Codex 桌面对话派单、查看进度、续跑和验收。',
  interface:{ displayName:'Codex Relay', shortDescription:'派单、续跑和验收', category:'Productivity' },
  hooks:'./hooks/hooks.json',
});
writeJSON(join(plugin, 'hooks', 'hooks.json'), { hooks:{
  SessionStart:event(),
  PreToolUse:event('^mcp__.*codex[-_]relay[-_]desktop.*__relay_(dispatch|inspect|control|wait)$'),
} });
writeJSON(join(plugin, '.mcp.json'), { mcpServers:{ 'codex-relay-desktop':{ type:'stdio', command:node,
  args:[launcher,'mcp'], env:{ CODEX_HOME:profile }, tool_timeout_sec:35 },
} });
if (!values['plugin-only']) {
  const service = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', serviceName);
  const quote = value => JSON.stringify(value.replaceAll('%','%%').replaceAll('$','$$'));
  mkdirSync(dirname(service), { recursive:true, mode:0o700 });
  writeFileSync(service, [
    '[Unit]', 'Description=Codex Relay for Codex Desktop', '[Service]', 'Type=simple',
    'Environment=' + quote('CODEX_HOME=' + profile), 'ExecStart=' + [node,launcher,'worker'].map(quote).join(' '),
    'Restart=on-failure', 'RestartSec=3', 'TimeoutStopSec=25', '[Install]', 'WantedBy=default.target', '',
  ].join('\n'));
  system('daemon-reload');
  system('enable','--now',serviceName);
}
codex('plugin','marketplace','add',marketplace);
codex('plugin','add',packageName + '@' + marketName);
if (values.panel) codex('features','enable','enable_mcp_apps');
console.log('已安装 ' + packageName + '@' + marketName);

if (values.community) {
  if (process.platform !== 'linux' || values['plugin-only'] || values.codex === 'codex')
    throw Error('--community 需要 Linux、独立后台和 --codex 指定的桌面版 CLI 路径。');
  const desktop = '/usr/share/applications/codex-desktop.desktop';
  const original = readFileSync(desktop,'utf8');
  const applications = join(process.env.XDG_DATA_HOME || join(homedir(),'.local','share'),'applications');
  const shortcut = join(applications,'codex-desktop.desktop');
  const marker = 'X-Codex-Relay-Managed=true';
  if (existsSync(shortcut) && !readFileSync(shortcut,'utf8').includes(marker))
    throw Error('已有自定义 ChatGPT Community 启动器。请在该启动器中设置 CODEX_CLI_PATH。');
  const wrapper = join(marketplace,'community-app-server');
  writeFileSync(wrapper,'#!/bin/sh\nexport CODEX_RELAY_DESKTOP_CODEX=' + shQuote(realpathSync(values.codex)) +
    '\nexec ' + [node,launcher,'bridge'].map(shQuote).join(' ') + ' "$@"\n',{ mode:0o700 });
  const execPath = '"' + wrapper.replace(/[\\`"$]/g,'\\$&').replaceAll('%','%%') + '"';
  if (!/^Exec=.*\/usr\/bin\/codex-desktop(?= |$)/m.test(original))
    throw Error('ChatGPT Community 的系统启动入口格式已变化。');
  const localized = original.replace(/^Exec=/m,'Exec=env CODEX_CLI_PATH=' + execPath + ' ').trimEnd();
  mkdirSync(applications,{ recursive:true });
  writeFileSync(shortcut,localized + '\n' + marker + '\n');
  console.log('ChatGPT Community 启动入口 ' + shortcut);
}
