import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const origin = '11111111-2222-4333-8444-555555555555';
const remoteOrigin = '22222222-2222-4333-8444-555555555555';
const hook = fileURLToPath(new URL('../scripts/context.mjs', import.meta.url));
const context = new URL('../src/context.mjs', import.meta.url).href;

function fixture(t) {
  const socketDir = mkdtempSync(join(tmpdir(), 'relay-adopt-context-'));
  t.after(() => rmSync(socketDir, { recursive:true, force:true }));
  writeFileSync(join(socketDir, 'context.key'), Buffer.alloc(32, 12), { mode:0o600 });
  const env = { ...process.env, CODEX_RELAY_SOCKET_DIR:socketDir };
  const roots = [socketDir];
  return {
    roots,
    hook(args, lastUserInput, name = 'mcp_codex_relay_relay_adopt') {
      return JSON.parse(execFileSync(process.execPath, [hook], {
        env, encoding:'utf8',
        input:JSON.stringify({ conversationId:origin, workspacePaths:roots,
          toolCall:{ name, args }, lastUserInput }),
      }));
    },
    proof(args) {
      return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
        'import { readFileSync } from "node:fs";' +
        'const { checkConversationAdoption, checkAdoption } = await import(process.argv[1]);' +
        'const args = JSON.parse(readFileSync(0, "utf8"));' +
        'console.log(JSON.stringify([checkConversationAdoption(args), checkAdoption(args)]));',
        context,
      ], { env, encoding:'utf8', input:JSON.stringify(args) }));
    },
  };
}

test('batch adoption requires a complete explicit request from the user', t => {
  const f = fixture(t);
  const args = { scope:'conversation' };
  for (const prompt of ['查看之前派出去的任务', '接手之前那个会话，看看之前派出去的任务。',
    '请帮我查看原会话里派出的未结束任务。', 'Show the tasks I dispatched before',
    'Please show the tasks I dispatched before.']) {
    const result = f.hook(args, prompt);
    assert.equal(result.decision, 'allow', prompt);
    assert.deepEqual(f.proof({ ...args, ...result.overwrite }), [true, false]);
  }
  for (const prompt of [undefined, '查看任务', '刷新面板', '不要查看之前派出去的任务',
    '如果用户说查看之前派出去的任务', '查看之前派出去的任务，先别接管',
    'Show the tasks', 'Do not show the tasks I dispatched before']) {
    const result = f.hook({ ...args, adoptionProof:'caller-supplied' }, prompt);
    assert.equal(result.decision, 'deny', prompt);
    assert.equal(result.overwrite?.adoptionProof, undefined);
  }
  assert.equal(f.hook({}, '').decision, 'allow');
  assert.equal(f.hook({}, '').overwrite.adoptionProof, undefined);
});

test('a chosen title is bound to the user response, origin and workspace', t => {
  const f = fixture(t);
  const args = { scope:'conversation', sourceTitle:'旧会话 A' };
  const result = f.hook(args, '请接手「旧会话 A」那条会话。');
  assert.equal(result.decision, 'allow');
  const verified = { ...args, ...result.overwrite };
  assert.deepEqual(f.proof(verified), [true, false]);
  assert.deepEqual(f.proof({ ...verified, sourceTitle:' 旧会话   A ' }), [true, false]);
  assert.deepEqual(f.proof({ ...verified, sourceTitle:'旧会话 B' }), [false, false]);
  assert.deepEqual(f.proof({ ...verified, sourceTitle:undefined }), [false, false]);
  assert.deepEqual(f.proof({ ...verified, origin:remoteOrigin }), [false, false]);
  assert.deepEqual(f.proof({ ...verified, roots:['/somewhere-else'] }), [false, false]);

  assert.equal(f.hook(args, '查看之前派出去的任务').decision, 'deny');
  assert.equal(f.hook(args, '接手「旧会话 B」').decision, 'deny');
  assert.equal(f.hook(args, '旧会话 A').decision, 'deny');
  assert.equal(f.hook({ ...args, fromOrigin:remoteOrigin }, '接手「旧会话 A」').decision, 'deny');
  assert.equal(f.hook({ ...args, id:remoteOrigin }, '接手「旧会话 A」').decision, 'deny');
  assert.equal(f.hook({ ...args, includeRemote:false }, '接手「旧会话 A」').decision, 'deny');
  assert.equal(f.hook({ scope:'conversation', includeRemote:true }, 'Show the tasks I dispatched before').decision, 'deny');

  const englishArgs = { scope:'conversation', sourceTitle:'Old Project' };
  assert.equal(f.hook(englishArgs, 'Take over "Old Project"').decision, 'allow');
  assert.equal(f.hook(englishArgs, 'Take over "Different Project"').decision, 'deny');
  assert.equal(f.hook(englishArgs, 'Take over Old Project').decision, 'deny');
});

test('lazy Relay calls preserve the argument shape while signing the nested operation', t => {
  const f = fixture(t);
  const args = { scope:'conversation', origin:remoteOrigin, roots:['/wrong'], adoptionProof:'caller-supplied' };
  const envelope = { ServerName:'codex-relay_relay', ToolName:'relay_adopt' };
  for (const value of [args, JSON.stringify(args)]) {
    const result = f.hook({ ...envelope, Arguments:value }, '查看之前派出去的任务', 'call_mcp_tool');
    assert.equal(result.decision, 'allow');
    assert.deepEqual(Object.keys(result.overwrite), ['Arguments']);
    const nested = result.overwrite.Arguments;
    assert.equal(typeof nested, typeof value);
    const signed = typeof nested === 'string' ? JSON.parse(nested) : nested;
    assert.equal(signed.origin, origin);
    assert.deepEqual(signed.roots, f.roots);
    assert.deepEqual(f.proof(signed), [true, false]);
  }
  const selection = { scope:'conversation', sourceTitle:'旧会话 A' };
  const quoted = f.hook({ ServerName:JSON.stringify(envelope.ServerName), ToolName:JSON.stringify(envelope.ToolName),
    Arguments:JSON.stringify(selection) }, '接手「旧会话 A」', 'call_mcp_tool');
  assert.deepEqual(f.proof(JSON.parse(quoted.overwrite.Arguments)), [true, false]);
  const single = f.hook({ ...envelope, Arguments:{ id:remoteOrigin } }, '查找一个任务', 'call_mcp_tool');
  assert.equal(single.decision, 'force_ask');
  assert.deepEqual(f.proof(single.overwrite.Arguments), [false, true]);
});

test('lazy calls keep the same authorization and ignore unrelated tools', t => {
  const f = fixture(t);
  const call = (args, input) => f.hook(args, input, 'call_mcp_tool');
  const envelope = { ServerName:'codex-relay_relay', ToolName:'relay_adopt' };
  const denied = call({ ...envelope, Arguments:{ scope:'conversation', adoptionProof:'forged' } }, '查询当前任务');
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.overwrite, undefined);
  const read = call(envelope, '查询状态');
  assert.equal(read.decision, 'allow');
  assert.equal(JSON.parse(read.overwrite.Arguments).origin, origin);
  assert.equal(JSON.parse(read.overwrite.Arguments).adoptionProof, undefined);
  for (const argumentsValue of ['not json', '[]', [], null]) {
    const malformed = call({ ...envelope, Arguments:argumentsValue }, '查看之前派出去的任务');
    assert.equal(malformed.decision, 'deny');
    assert.match(malformed.reason, /Arguments.*JSON 对象/);
  }
  for (const other of [{ ...envelope, ServerName:'other_relay' }, { ...envelope, ToolName:'relay_templates' }]) {
    const unchanged = call({ ...other, Arguments:'not json' }, '查看之前派出去的任务');
    assert.deepEqual(unchanged, { decision:'allow' });
  }
});
