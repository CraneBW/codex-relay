import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../src/isolated-codex.sh',import.meta.url));
for (const shell of ['/bin/sh','/bin/dash'].filter(existsSync)) {
  test('fresh and repeated starts check isolated context before exec with '+shell,t => {
    const home = realpathSync(mkdtempSync('/tmp/relay profile 测试 '));
    t.after(()=>rmSync(home,{recursive:true,force:true}));
    const config = join(home,'.codex'), clean = join(config,'relay-profile-v1');
    const configFile = join(clean,'config.toml'), base = join(clean,'relay-base-v1.md');
    const env = { PATH:'/usr/bin:/bin', HOME:home, CODEX_THREAD_ID:'parent', CODEX_SESSION_ID:'parent' };
    const inspect = 'printf "%s\\n" "$CODEX_HOME" "$CODEX_SQLITE_HOME" "$CODEX_SESSION_ID" "$CODEX_THREAD_ID" "$@"';
    const run = () => spawnSync(shell,[launcher,shell,'-c',inspect,'probe','respect spaces'],{env,encoding:'utf8'});
    const good = () => {
      const {stdout,stderr,status} = run();
      assert.equal(status,0,stderr);
      assert.deepEqual(stdout.split('\n'),[clean,config,'','','respect spaces','-c','model_instructions_file='+base,'']);
    };
    const refused = () => {
      const {stdout,status} = run();
      assert.equal(status,78);
      assert.equal(stdout,'');
    };
    mkdirSync(config);
    writeFileSync(join(config,'AGENTS.md'),'belongs only to the parent');
    good();
    assert.ok(!existsSync(join(clean,'AGENTS.md')));
    assert.equal(readlinkSync(join(clean,'sessions')),'../sessions');
    writeFileSync(configFile,'developer_instructions="unexpected"');
    refused();
    unlinkSync(configFile);
    writeFileSync(join(config,'config.toml'),'');
    good();
    assert.equal(readlinkSync(configFile),'../config.toml');
    for (const wrong of ['../sessions','../config.toml\n']) {
      unlinkSync(configFile);
      symlinkSync(wrong,configFile);
      refused();
    }
    unlinkSync(configFile);
    good();
    writeFileSync(join(clean,'AGENTS.override.md'),'stop');
    refused();
    unlinkSync(join(clean,'AGENTS.override.md'));
    appendFileSync(base,'additional input');
    refused();
  });
}

test('a burst of cold launches shares one intact profile',async t => {
  const home = realpathSync(mkdtempSync('/tmp/relay-profile-burst-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const config = join(home,'.codex');
  mkdirSync(config);
  writeFileSync(join(config,'config.toml'),'');
  const run = promisify(execFile);
  const launches = await Promise.allSettled(Array.from({length:24},() =>
    run('/bin/sh',[launcher,'/usr/bin/true'],{env:{HOME:home,PATH:'/usr/bin:/bin'}})));
  for (const result of launches) assert.equal(result.status,'fulfilled',result.reason?.message);
  const clean = join(config,'relay-profile-v1');
  for (const name of ['config.toml','sessions','archived_sessions','session_index.jsonl'])
    assert.equal(readlinkSync(join(clean,name)),'../'+name);
});
