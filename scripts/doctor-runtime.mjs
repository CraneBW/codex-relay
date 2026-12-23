import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { diagnoseRuntime, hostObservation, installedBuild, probeWorker } from '../src/runtime-health.mjs';
import { fingerprint } from './dist-status.mjs';

function checkReceipt(root, installed, report) {
  let receipt;
  const path = join(root, '.codex-relay-installed.json');
  try { receipt = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    return report(error.code === 'ENOENT' ? 'WARN' : 'FAIL', '安装回执', path + ' · ' +
      (error.code === 'ENOENT' ? '尚无安装回执' : error.message));
  }
  try {
    const files = new Set([installed.manifest, 'dist/server.cjs', 'sidecars/events/worker.mjs', 'sidecars/events/host.mjs']);
    // The sidecar imports its store and supervisor from src at startup. A partial
    // installation can have a matching worker entry point and different modules.
    for (const name of Object.keys(receipt)) {
      if (name === 'package.json' || name === 'dist/runtime-manifest.json' || /^src\/[\w.-]+\.(mjs|md)$/.test(name))
        files.add(name);
    }
    for (const file of files) {
      if (!Object.hasOwn(receipt, file)) throw Error('回执缺少 ' + file);
      if (fingerprint(join(root, file)) !== receipt[file]) throw Error(file + ' 与回执摘要不同');
    }
    report('OK', '安装回执', '构建清单、MCP 和 worker 运行文件与安装回执一致');
  } catch (error) { report('FAIL', '安装回执', error.message + ' · 请核对安装包并重新安装'); }
}

export async function checkRuntime(root, socket, mcpReport, report) {
  const installed = installedBuild(root);
  report(installed.buildId ? 'OK' : 'WARN', '磁盘构建', join(root, installed.manifest) + ' · ' +
    (installed.buildId ?? installed.detail));
  checkReceipt(root, installed, report);
  let mcp = { status: 'unobserved' };
  if (mcpReport) {
    try {
      mcp = hostObservation(JSON.parse(readFileSync(mcpReport, 'utf8')));
      report('OK', '宿主 MCP 报告', [mcpReport, mcp.observedAt].filter(Boolean).join(' · '));
    }
    catch (error) { report('FAIL', '宿主 MCP 报告', error.message); }
  }
  const worker = await probeWorker(socket);
  if (worker.runtime?.executionOwner) {
    const { executionOwner, service, jobScopes } = worker.runtime;
    report(executionOwner === 'inline' ? 'WARN' : 'OK', '执行进程归属',
      [executionOwner, service, jobScopes && '独立任务资源组'].filter(Boolean).join(' · '));
  }
  for (const [role, observation] of [['worker', worker], ['mcp', mcp]]) {
    const info = diagnoseRuntime(role, installed, observation);
    const level = info.status === 'current' ? 'OK' : ['stale', 'legacy', 'incompatible'].includes(info.status) ? 'FAIL' : 'WARN';
    const details = [info.status, info.version, info.buildId,
      info.protocol && info.protocol.name + ' v' + info.protocol.min + '–v' + info.protocol.max,
      info.mcpProtocolVersions?.join('/'), info.capabilities?.join(', '), info.detail, info.advice];
    report(level, role === 'mcp' ? '宿主 MCP' : '运行 worker', details.filter(Boolean).join(' · '));
  }
}
