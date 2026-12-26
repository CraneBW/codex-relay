import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { checkRuntime } from '../scripts/doctor-runtime.mjs';
import { fingerprint } from '../scripts/dist-status.mjs';
import { diagnoseRuntime, hostObservation, installedBuild, probeWorker } from '../src/runtime-health.mjs';
import { WorkerClient } from '../src/worker-client.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const manifest = 'dist/runtime-manifest.json';
const workerEntry = 'sidecars/events/worker.mjs';
const serverEntry = 'dist/server.cjs';
const temp = () => mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-health-'));
const json = (path, value) => writeFileSync(path, JSON.stringify(value));

test('old build manifest has a stable content fingerprint; missing and malformed manifests stay unknown', () => {
  const root = temp();
  try {
    mkdirSync(join(root, 'dist'));
    assert.equal(installedBuild(root).buildId, null);
    const old = join(root, 'dist/build-manifest.json');
    json(old, { 'dist/server.cjs': 'old-digest' });
    assert.equal(installedBuild(root).buildId, 'legacy-sha256:' + fingerprint(old));
    json(join(root, manifest), { buildId: 'release-b' });
    assert.equal(installedBuild(root).buildId, 'release-b');
    json(join(root, manifest), {});
    assert.equal(installedBuild(root).buildId, null);
    assert.match(installedBuild(root).detail, /buildId/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy host evidence must identify Relay and its complete tool list', () => {
  const tools = [{ name: 'relay_dispatch' }];
  assert.deepEqual(hostObservation({ result: { tools } }), { status: 'legacy' });
  assert.equal(hostObservation({ tools, nextCursor: 'next' }).status, 'unobserved');
  assert.equal(hostObservation({ tools: [...tools, { name: 'relay_health' }] }).status, 'unobserved');
  assert.throws(() => hostObservation({ tools: [{ name: 'another_tool' }] }), /Relay/);
});

test('matching fingerprints surface protocol drift and missing capabilities independently', () => {
  const installed = { buildId: 'same' };
  const runtime = { buildId: 'same', protocol: { name: 'relay-worker', min: 1, max: 5 },
    capabilities: ['health', 'inspect.acknowledge', 'adopt.scope', 'dispatch.worktree'] };
  const wire = diagnoseRuntime('worker', installed, { runtime });
  assert.equal(wire.status, 'incompatible');
  assert.match(wire.detail, /v1–v15/);
  const host = { ...runtime, protocol: { ...runtime.protocol, max: 15 }, capabilities: ['relay_health'] };
  const features = diagnoseRuntime('mcp', installed, hostObservation({ mcp: host }));
  assert.equal(features.status, 'incompatible');
  assert.match(features.detail, /缺少能力 .*inspect\.acknowledge/);
  for (const capability of ['inspect.waitForUser', 'control.resumeIntent', 'control.waitForMerge', 'control.items', 'board.workspaceHost', 'notice.replyRoute', 'dispatch.inputFiles'])
    assert.ok(features.detail.includes(capability));
});

test('versioned parameters never fall back to an older application call', async () => {
  const dir = temp(), path = join(dir, 'events.sock'), requests = [];
  const server = net.createServer(socket => {
    let input = '';
    socket.setEncoding('utf8').on('data', part => {
      input += part;
      const frames = input.split('\n');
      input = frames.pop();
      for (const frame of frames) {
        const { id, method } = JSON.parse(frame);
        const reply = id === 0 ? { id, result: {} } : { id, error: '未知方法。' };
        if (id !== 0) requests.push(method);
        socket.write(JSON.stringify(reply) + '\n');
      }
    });
  });
  const client = new WorkerClient(path);
  try {
    server.listen(path);
    await once(server, 'listening');
    for (const [method, args] of [
      ['control', { action: 'resume', resumeIntent: 'followup' }],
      ['control', { action: 'accept', waitForMerge: false }],
      ['board', { workspaceHost: 'local' }],
      ['inspect', { waitForUser: false }],
      ['dispatch', { replyRoute: 's-12345678' }],
      ['dispatch', { inputFiles:['input.txt'] }],
      ['control', { action:'accept', items:[] }],
      ['discuss', {}],
      ['discuss', { effort:'medium' }],
      ['dispatch', { model:'gpt-6.3-astra' }],
      ['control', { action:'resume', effort:'persistent' }],
      ['inspect', { replyOffset:0 }],
      ['routeReady', {}],
      ['inspect', { filesOffset:0 }],
    ]) await assert.rejects(client.request(method, args), /旧版/);
    assert.deepEqual(requests, ['v6/control', 'v6/control', 'v6/board', 'v6/inspect', 'v15/dispatch', 'v15/dispatch', 'v11/control',
      'v15/discuss', 'v15/discuss', 'v15/dispatch', 'v12/control', 'v13/inspect', 'v14/routeReady', 'v14/inspect']);
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('health uses one read-only socket frame and distinguishes a pre-health worker from a broken response', async () => {
  const dir = temp(), path = join(dir, 'events.sock'), requests = [];
  const replies = ['{"error":"未知方法。"}\n', '{"result":{}}\n', '{malformed\n'];
  const server = net.createServer(socket => socket.once('data', frame => {
    requests.push(JSON.parse(frame));
    socket.end(replies.shift());
  }));
  try {
    server.listen(path);
    await once(server, 'listening');
    assert.equal((await probeWorker(path)).status, 'legacy');
    assert.equal((await probeWorker(path)).status, 'unavailable');
    assert.equal((await probeWorker(path)).status, 'unavailable');
    assert.deepEqual(requests, Array.from({ length: 3 }, () => ({ method: 'health', args: {} })));
  } finally { await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); }
});

test('a worker that ignores the compact envelope still returns an equivalent conversation receipt', async () => {
  const dir = temp(), path = join(dir, 'events.sock'), requests = [];
  const task = { id:'task', status:'review', noticeId:'event', result:{ evidence:'evidence' }, usage:{ totalTokens:44 } };
  const server = net.createServer(socket => {
    let input = '';
    socket.setEncoding('utf8').on('data', data => {
      input += data;
      const frames = input.split('\n');
      input = frames.pop();
      for (const frame of frames) {
        const request = JSON.parse(frame);
        if (request.id) requests.push(request);
        socket.write(JSON.stringify({ id:request.id, result:request.id ? task : {} }) + '\n');
      }
    });
  });
  const client = new WorkerClient(path);
  try {
    server.listen(path);
    await once(server, 'listening');
    const args = { id:'task', review:true, expectedNotice:'event' };
    const compact = await client.request('inspect', args, undefined, { compact:true });
    const { usage, ...expected } = task;
    assert.deepEqual(compact, expected);
    assert.deepEqual(await client.request('inspect', args), task);
    assert.deepEqual(requests, [
      { id:1, method:'v3/inspect', args, compact:true }, { id:2, method:'v3/inspect', args },
    ]);
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive:true, force:true });
  }
});

test('live bundled MCP, sidecar and doctor distinguish upgrades, legacy host, offline and matching builds', async () => {
  const root = temp(), socketDir = join(root, 'socket'), data = join(root, 'data');
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: root, CODEX_RELAY_SOCKET_DIR: socketDir,
    CODEX_RELAY_DATA: data, CODEX_RELAY_CODEX: process.execPath, CODEX_RELAY_AGENTAPI: process.execPath };
  const socket = join(socketDir, 'events.sock'), saved = join(root, 'host.json');
  let worker, mcp, workerErrors = '';
  async function startWorker() {
    worker = spawn(process.execPath, [join(root, workerEntry)], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
    worker.stderr.setEncoding('utf8').on('data', text => { workerErrors += text; });
    for (let i = 0; i < 200 && !existsSync(socket); i++) {
      if (worker.exitCode !== null) throw Error(workerErrors);
      await delay(25);
    }
    assert.ok(existsSync(socket), 'worker socket: ' + workerErrors);
  }
  async function stopWorker() {
    if (worker?.exitCode === null && worker.signalCode === null) {
      const closed = once(worker, 'exit');
      worker.kill('SIGTERM');
      await closed;
    }
    worker = undefined;
  }
  async function startMcp() {
    await mcp?.close();
    mcp = new Client({ name: 'health-fixture', version: '1' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, serverEntry)], env, cwd: root }));
  }
  function installBuild(buildId) {
    json(join(root, manifest), { buildId });
    json(join(root, '.codex-relay-installed.json'), Object.fromEntries(
      [manifest, serverEntry, workerEntry, 'sidecars/events/host.mjs', 'src/supervisor.mjs']
        .map(name => [name, fingerprint(join(root, name))])));
  }
  async function observations(mcpStatus, workerStatus) {
    const response = await mcp.callTool({ name: 'relay_health', arguments: {} });
    const { mcp: host, worker: sidecar } = response.structuredContent;
    assert.equal(host.status, mcpStatus);
    assert.equal(sidecar.status, workerStatus);
    json(saved, { jsonrpc: '2.0', id: 1, result: response });
    const lines = [];
    await checkRuntime(root, socket, saved, (level, label, detail) => lines.push([label, detail, level]));
    assert.equal(lines.find(([label]) => label === '安装回执')[2], 'OK');
    for (const [label, status] of [['宿主 MCP', mcpStatus], ['运行 worker', workerStatus]])
      assert.equal(lines.find(([name]) => name === label)[1].split(' · ')[0], status);
    return response.structuredContent;
  }
  try {
    for (const name of ['src', 'sidecars', 'scripts', 'package.json']) cpSync(join(repo, name), join(root, name), { recursive: true });
    mkdirSync(join(root, 'dist'));
    await build({ entryPoints: [join(repo, 'src/server.mjs')], bundle: true, platform: 'node', format: 'cjs',
      target: 'node22', outfile: join(root, serverEntry), logLevel: 'silent' });
    installBuild('release-a');
    await startWorker();
    const multiplexed = new WorkerClient(socket);
    try { assert.equal((await multiplexed.request('health', {})).buildId, 'release-a'); }
    finally { multiplexed.close(); }
    installBuild('release-b');
    await startMcp();
    const tools = new Map((await mcp.listTools()).tools.map(tool => [tool.name, tool]));
    const healthTool = tools.get('relay_health');
    assert.equal(healthTool.annotations.readOnlyHint, true);
    const first = await observations('current', 'stale');
    assert.equal(first.worker.buildId, 'release-a');
    assert.equal(first.mcp.buildId, first.installed.buildId);
    assert.match(first.worker.advice, /重启 codex-relay\/events/);
    assert.ok(first.worker.capabilities.includes('health'));
    assert.ok(first.mcp.mcpProtocolVersions.includes('2025-11-25'));
    assert.deepEqual(first.mcp.protocol, first.worker.protocol);
    assert.equal(first.worker.protocol.max, 15);
    for (const [name, field, capability] of [
      ['relay_inspect', 'waitForUser', 'inspect.waitForUser'],
      ['relay_control', 'resumeIntent', 'control.resumeIntent'],
      ['relay_control', 'waitForMerge', 'control.waitForMerge'],
      ['relay_control', 'items', 'control.items'],
      ['relay_board_changes', 'workspaceHost', 'board.workspaceHost'],
      ['relay_dispatch', 'replyRoute', 'notice.replyRoute'],
      ['relay_dispatch', 'inputFiles', 'dispatch.inputFiles'],
      ['relay_dispatch', 'model', 'dispatch.astra63'],
      ['relay_dispatch', 'effort', 'effort.persistent'],
      ['relay_discuss', 'model', 'discuss.model'],
      ['relay_discuss', 'effort', 'discuss.effort'],
    ]) {
      assert.ok(Object.hasOwn(tools.get(name).inputSchema.properties, field), field);
      assert.ok(first.mcp.capabilities.includes(capability));
      assert.ok(first.worker.capabilities.includes(capability));
    }

    await stopWorker();
    installBuild('release-c');
    await startWorker();
    const second = await observations('stale', 'current');
    assert.equal(second.mcp.buildId, 'release-b');
    assert.equal(second.worker.buildId, 'release-c');
    assert.match(second.mcp.advice, /重新连接当前宿主/);

    await startMcp();
    const db = join(data, 'tasks.sqlite');
    const before = [db, db + '-wal'].filter(existsSync).map(fingerprint);
    await observations('current', 'current');
    assert.deepEqual([db, db + '-wal'].filter(existsSync).map(fingerprint), before);
    json(saved, { result: { tools: [{ name: 'relay_dispatch' }] } });
    const cli = await promisify(execFile)(process.execPath,
      [join(root, 'scripts/doctor.mjs'), '--mcp-health', saved, '--plugin-root', root], { cwd: root, env })
      .catch(error => error);
    assert.equal(cli.code, 1);
    assert.match(cli.stdout, /\[FAIL\] 宿主 MCP · legacy .*重新连接当前宿主/);
    assert.match(cli.stdout, /\[OK\] 运行 worker · current/);
    assert.match(cli.stdout, /\[OK\] 安装回执/);

    await stopWorker();
    const offline = await observations('current', 'offline');
    assert.match(offline.worker.advice, /启用 codex-relay\/events/);
    assert.equal(existsSync(socket), false);
    const receiptPath = join(root, '.codex-relay-installed.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    json(receiptPath, { ...receipt, [manifest]: 'wrong' });
    const lines = [];
    await checkRuntime(root, socket, undefined, (level, label, detail) => lines.push([level, label, detail].join(' ')));
    assert.match(lines.join('\n'), /FAIL 安装回执 .*runtime-manifest\.json/);
    assert.match(lines.join('\n'), /WARN 宿主 MCP unobserved/);
    json(receiptPath, receipt);
    writeFileSync(join(root, 'src/supervisor.mjs'), '// interrupted upgrade\n');
    const partial = [];
    await checkRuntime(root, socket, undefined, (level, label, detail) => partial.push([level, label, detail].join(' ')));
    assert.match(partial.join('\n'), /FAIL 安装回执 .*src\/supervisor\.mjs/);
  } finally {
    await mcp?.close();
    await stopWorker();
    rmSync(root, { recursive: true, force: true });
  }
});
