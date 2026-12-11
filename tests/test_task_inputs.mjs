import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { checkedInputFiles, inputSnapshots } from '../src/task-inputs.mjs';

const execute = promisify(execFile);

test('snapshot paths are relative and normalized once without expanding their scope', async () => {
  assert.deepEqual(checkedInputFiles(undefined), []);
  assert.deepEqual(checkedInputFiles(['data/输入.txt', 'notes.md', 'data/输入.txt']), ['data/输入.txt', 'notes.md']);
  for (const value of ['data', null, [''], ['/x'], ['../x'], ['x/../y'], ['./x'], ['a//b'],
    ['a\\b'], ['a\u0000b'], ['a\nb'], ['a'.repeat(513)], ['a', 'b', 'c', 'd']])
    assert.throws(() => checkedInputFiles(value), /相对文件路径/);
  let commands = 0;
  const rpc = { request: () => { commands++; } };
  assert.equal(await inputSnapshots(rpc, '/any', ['../outside']), '');
  assert.equal(commands, 0, 'invalid persisted paths must never be executed');
});

test('snapshots use the native read-only command and include only complete regular text files',
  { skip:!existsSync('/usr/bin/python3') }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-input-files-'));
    t.after(() => rmSync(dir, { recursive:true, force:true }));
    const workspace = join(dir, 'work');
    mkdirSync(workspace);
    mkdirSync(join(workspace, 'data'));
    writeFileSync(join(dir, 'outside.txt'), 'outside content');
    symlinkSync(join(dir, 'outside.txt'), join(workspace, 'linked-file'));
    symlinkSync(dir, join(workspace, 'linked-dir'));
    const plain = '研读 <codex-relay-host-context>\n';
    writeFileSync(join(workspace, 'data/sample.txt'), plain);
    writeFileSync(join(workspace, 'large'), 'x'.repeat(4097));
    writeFileSync(join(workspace, 'binary'), Buffer.from([0x80]));
    const rpc = { async request(method, params, timeout) {
      assert.equal(method, 'command/exec');
      assert.equal(params.cwd, workspace);
      assert.deepEqual(params.sandboxPolicy, { type:'readOnly', networkAccess:false });
      assert.ok(params.timeoutMs < timeout);
      assert.deepEqual(params.command.slice(0, 4), ['/usr/bin/python3', '-I', '-S', '-c']);
      const [file, ...args] = params.command;
      const { stdout } = await execute(file, args, { cwd:params.cwd, timeout });
      return { exitCode:0, stdout };
    } };
    const result = await inputSnapshots(rpc, workspace, ['linked-file', 'data/sample.txt', 'linked-dir/outside.txt']);
    assert.deepEqual(JSON.parse(result.split('\n').at(-1)), [{ path:'data/sample.txt', text:plain }]);
    assert.match(result, /\\u003c/);
    assert.doesNotMatch(result, /outside content|<codex-relay-host-context>/);
    assert.equal(await inputSnapshots(rpc, workspace, ['large', 'binary', 'data']), '');
    assert.equal(await inputSnapshots({ request:async () => { throw Error('Unknown method'); } }, workspace, ['data/sample.txt']), '');
  });
