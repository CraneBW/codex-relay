// A login service may outlive its checkout, a download, or a mounted volume.
// Share verified code by build, never task stores, profiles or credentials.
import { cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint, verifiedPayload } from './dist-status.mjs';

export function stageRuntime(source) {
  const { buildId,version,files } = verifiedPayload(source);
  const home = homedir();
  const parent = process.platform === 'darwin'
    ? join(home,'Library','Application Support','Codex Relay','releases')
    : join(home,'.local','share','codex-relay-runtime');
  const destination = join(parent,buildId,'codex-relay');
  mkdirSync(parent,{recursive:true,mode:0o700});
  const entry = join(parent,buildId);
  const check = root => {
    const info=lstatSync(root);
    if (!info.isDirectory() || info.uid!==process.getuid() || verifiedPayload(root).buildId!==buildId)
      throw Error('已存在的后台程序目录与发布清单不符。' + root);
  };
  if (!lstatSync(entry,{throwIfNoEntry:false})) {
    const stage=mkdtempSync(join(parent,'.stage-'));
    try {
      const next=join(stage,'codex-relay');
      for (const [name,hash] of Object.entries(files)) {
        const target=join(next,name);
        mkdirSync(dirname(target),{recursive:true,mode:0o700});
        cpSync(join(source,name),target,{force:false,errorOnExist:true});
        if (fingerprint(target)!==hash) throw Error('准备后台程序时文件发生变化。' + name);
      }
      check(next);
      try { renameSync(stage,entry); }
      catch (error) { if (!['ENOTEMPTY','EEXIST'].includes(error.code)) throw error; }
    } finally { rmSync(stage,{recursive:true,force:true}); }
  }
  if (!lstatSync(entry).isDirectory()) throw Error('后台版本目录异常。');
  check(destination);
  return {root:realpathSync(destination),buildId,version};
}

if (process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  console.log(JSON.stringify(stageRuntime(fileURLToPath(new URL('../',import.meta.url)))));
}
