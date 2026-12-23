// Stage on the executor, outside the project. Only a generated path and byte count
// enter the command line. Failure must never be mistaken for complete evidence.
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { sshExec } from './execution.mjs';

function pipe(host, command, data = '') {
  const { file, args } = host ? sshExec(host, command) : { file:'/bin/sh', args:['-c',command] };
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout:30000 }, error =>
      error ? reject(Error('执行机无法保存或清理完整材料。' + error.message)) : resolve());
    child.stdin.on('error', reject);
    child.stdin.end(data);
  });
}

export async function stageEvidence(host, data) {
  const dir = '/tmp/codex-relay-evidence-' + randomUUID();
  const path = dir + '/input.txt';
  const remove = () => pipe(host, 'rm -f ' + path + ' && rmdir ' + dir);
  await pipe(host, 'umask 077; mkdir ' + dir + ' || exit 1; ' +
    'cat >' + path + ' && test "$(wc -c <' + path + ')" -eq ' + Buffer.byteLength(data) +
    ' || { rm -f ' + path + '; rmdir ' + dir + '; exit 1; }', data);
  return { path, remove };
}
