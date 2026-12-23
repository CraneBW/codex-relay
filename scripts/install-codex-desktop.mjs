import { bootstrapAgent, prepareUpgrade, waitForWorker } from './service-ready.mjs';
import { localEndpoint } from '../src/local-endpoint.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { stageRuntime } from './service-runtime.mjs';
import { serviceNode as node } from '../src/service-node.mjs';

const { values } = parseArgs({ options:{ codex:{ type:'string', default:'codex' }, panel:{ type:'boolean' },
  'plugin-only':{ type:'boolean' }, community:{ type:'boolean' }, 'macos-app':{ type:'string' } } });
const mac = process.platform === 'darwin';
const macApp = values['macos-app'];
if (values.community && (process.platform !== 'linux' || values['plugin-only'] || values.codex === 'codex'))
  throw Error('--community 需要 Linux、独立后台和 --codex 指定的桌面版 CLI 路径。');
if (macApp && (!mac || values['plugin-only'] || !existsSync(macApp) || !existsSync(values.codex)))
  throw Error('--macos-app 需要 macOS、独立后台、应用路径和 --codex 指定的桌面版 CLI 路径。');
const { root, version, buildId } = stageRuntime(fileURLToPath(new URL('../', import.meta.url)));
const profile = realpathSync(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')));
const marketplace = join(profile, 'codex-relay-marketplace');
const packageName = 'codex-relay-desktop';
const marketName = 'codex-relay-local';
const plugin = join(marketplace, 'plugins', packageName);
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
const upgrade = values['plugin-only'] ? null : await prepareUpgrade(localEndpoint('desktop',profile),join(profile,'codex-relay-desktop'));
try {
  const config = join(profile, 'config.toml');
  if (existsSync(config)) {
    const backup = join(profile, basename(config) + '.before-relay-desktop-' + Date.now());
    cpSync(config, backup, { errorOnExist:true, force:false });
    console.log('Codex 配置备份 ' + backup);
  }
  const event = (matcher, options) => [{ ...(matcher ? { matcher } : {}), hooks:[{ type:'command', command:shellCommand, timeout:5, ...options }] }];
  const tool = actions => '^mcp__.*codex[-_]relay[-_]desktop.*__relay_(' + actions + ')$';
  writeJSON(join(marketplace, '.agents', 'plugins', 'marketplace.json'), { name:marketName,
    interface:{ displayName:'Codex Relay 本机插件' },
    plugins:[{ name:packageName, source:{ source:'local', path:'./plugins/' + packageName } }],
  });
  // One on-demand playbook for the desktop marketplace and the Antigravity
  // plugin. The staged, verified runtime is the source even on a reinstall.
  const playbook = join('skills','codex-playbook','SKILL.md');
  mkdirSync(dirname(join(plugin,playbook)), { recursive:true, mode:0o700 });
  cpSync(join(root,playbook),join(plugin,playbook));
  writeJSON(join(plugin, '.codex-plugin', 'plugin.json'), {
    name:packageName, version:version + '+' + buildId.slice(0, 12),
    description:'从 Codex 桌面对话派单、与 Astra 6.3 只读讨论、续跑和验收。',
    interface:{ displayName:'Codex Relay', shortDescription:'派单、Astra 讨论和验收', category:'Productivity' },
    hooks:'./hooks/hooks.json', skills:'./skills/',
  });
  writeJSON(join(plugin, 'hooks', 'hooks.json'), { hooks:{
    SessionStart:event(),
    PreToolUse:event(tool('dispatch|discuss|inspect|control|wait')),
    ...(mac ? {
      PostToolUse:event(tool('dispatch|discuss|control'), { async:true, timeout:900 }),
      UserPromptSubmit:event(),
    } : {}),
  } });
  writeJSON(join(plugin, '.mcp.json'), { mcpServers:{ 'codex-relay-desktop':{ type:'stdio', command:node,
    args:[launcher,'mcp'], env:{ CODEX_HOME:profile }, tool_timeout_sec:35 },
  } });
  if (mac && !values['plugin-only']) {
    const label = 'local.' + serviceName.slice(0, -'.service'.length);
    const domain = 'gui/' + process.getuid();
    const agents = join(homedir(), 'Library', 'LaunchAgents');
    const plist = join(agents, label + '.plist');
    const data = join(profile, 'codex-relay-desktop');
    mkdirSync(agents, { recursive:true, mode:0o700 });
    mkdirSync(data, { recursive:true, mode:0o700 });
    const spec = { Label:label, ProgramArguments:[node,launcher,'worker'], RunAtLoad:true,
      KeepAlive:{ SuccessfulExit:false }, ExitTimeOut:25, WorkingDirectory:data,
      StandardErrorPath:join(data,'worker.log'),
      EnvironmentVariables:{ CODEX_HOME:profile, PATH:[dirname(node),'/opt/homebrew/bin','/usr/local/bin',
        join(homedir(),'.local/bin'),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':') } };
    const xml = execFileSync('/usr/bin/plutil', ['-convert','xml1','-o','-','--','-'], { input:JSON.stringify(spec) });
    const ctl = (...args) => execFileSync('/bin/launchctl', args, { stdio:'inherit' });
    upgrade?.check();
    if (spawnSync('/bin/launchctl',['print',domain + '/' + label],{ stdio:'ignore' }).status === 0)
      ctl('bootout',domain + '/' + label);
    writeFileSync(plist, xml, { mode:0o600 });
    await bootstrapAgent(domain,plist);
    console.log('Codex Relay LaunchAgent ' + plist);
  } else if (!values['plugin-only']) {
    const service = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', serviceName);
    const quote = value => JSON.stringify(value.replaceAll('%','%%').replaceAll('$','$$'));
    mkdirSync(dirname(service), { recursive:true, mode:0o700 });
    writeFileSync(service, [
      '[Unit]', 'Description=Codex Relay for Codex Desktop', '[Service]', 'Type=simple',
      'Environment=' + quote('CODEX_HOME=' + profile), 'ExecStart=' + [node,launcher,'worker'].map(quote).join(' '),
      'Environment=CODEX_RELAY_JOB_SCOPES=' + (process.env.CODEX_RELAY_JOB_SCOPES === '0' ? '0' : '1'),
      'Restart=on-failure', 'RestartSec=3', 'KillMode=mixed', 'TimeoutStopSec=25', '[Install]', 'WantedBy=default.target', '',
    ].join('\n'));
    system('daemon-reload');
    system('enable',serviceName);
    upgrade?.check();
    system('restart',serviceName);
  }
} finally { upgrade?.close(); }
if (!values['plugin-only']) await waitForWorker(join(localEndpoint('desktop', profile), 'events.sock'), buildId);
codex('plugin','marketplace','add',marketplace);
codex('plugin','add',packageName + '@' + marketName);
if (values.panel) codex('features','enable','enable_mcp_apps');
console.log('已安装 ' + packageName + '@' + marketName);

if (values.community || macApp) {
  const wrapper = join(marketplace, macApp ? 'macos-app-server' : 'community-app-server');
  writeFileSync(wrapper,'#!/bin/sh\nexport CODEX_RELAY_DESKTOP_CODEX=' + shQuote(realpathSync(values.codex)) +
    '\nexec ' + [node,launcher,'bridge'].map(shQuote).join(' ') + ' "$@"\n',{ mode:0o700 });
  if (macApp) {
    // Scope the override to this launch only. Leave the signed app and other CLI clients intact.
    const apps = join(homedir(),'Applications');
    const shortcut = join(apps,'Codex Relay.app');
    const command = ['/usr/bin/open','--env','CODEX_CLI_PATH=' + wrapper,realpathSync(macApp)].map(shQuote).join(' ');
    mkdirSync(apps,{ recursive:true, mode:0o700 });
    const marker = join(shortcut,'Contents','Resources','codex-relay-launcher');
    if (existsSync(shortcut) && !existsSync(marker)) throw Error('已有自定义 Codex Relay.app，请先移走该启动器。');
    execFileSync('/usr/bin/osacompile',['-o',shortcut,'-e','do shell script ' + JSON.stringify(command)]);
    writeFileSync(marker,profile);
    execFileSync('/usr/bin/codesign',['--force','--sign','-',shortcut]);
    console.log('Codex Relay 启动入口 ' + shortcut);
  }
}

if (values.community) {
  const desktop = '/usr/share/applications/codex-desktop.desktop';
  const original = readFileSync(desktop,'utf8');
  const applications = join(process.env.XDG_DATA_HOME || join(homedir(),'.local','share'),'applications');
  const shortcut = join(applications,'codex-desktop.desktop');
  const marker = 'X-Codex-Relay-Managed=true';
  if (existsSync(shortcut) && !readFileSync(shortcut,'utf8').includes(marker))
    throw Error('已有自定义 ChatGPT Community 启动器。请在该启动器中设置 CODEX_CLI_PATH。');
  const wrapper = join(marketplace,'community-app-server');
  const execPath = '"' + wrapper.replace(/[\\`"$]/g,'\\$&').replaceAll('%','%%') + '"';
  if (!/^Exec=.*\/usr\/bin\/codex-desktop(?= |$)/m.test(original))
    throw Error('ChatGPT Community 的系统启动入口格式已变化。');
  const localized = original.replace(/^Exec=/m,'Exec=env CODEX_CLI_PATH=' + execPath + ' ').trimEnd();
  mkdirSync(applications,{ recursive:true });
  writeFileSync(shortcut,localized + '\n' + marker + '\n');
  console.log('ChatGPT Community 启动入口 ' + shortcut);
}
