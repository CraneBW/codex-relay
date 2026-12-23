// Only public adapter sources belong in a release. Never walk a user's
// deployment directory or include generated profiles, databases and queues.
export const targets={
  web:['relay_web.py','client.mjs'],
  arch:['README.md','GEMINI.md','arch_media.py','config.py','notify.py','relay_mcp.py','relay-wake.js',
    'relay-gemini-wake.service','relay-gemini-wake.timer'],
  bridge:['bridge.py','mac_write.py','mac-relay.py','relay-tasks.mjs','relay-worker.sh'],
  mac:['Ax.swift','Wake.swift','sd_agent.py','Relay.skill','Relay.html','workspace.md',
    'Tasks/manual.md','Tasks/receipts.md','mac-relay-scan.py','Tasks/arch_sd.py','Tasks/relay.py','Tasks/relay_auto.py'],
};
export const payload=['README.md','stage.mjs','profile.json','upgrade.py',
  'examples/relay-dev/check.mjs','examples/relay-dev/host.py',
  'shared/media_files.py','shared/relay_client.py',
  ...Object.entries(targets).flatMap(([role,files])=>files.map(name=>role+'/'+name))];
