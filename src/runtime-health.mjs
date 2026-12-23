import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { version } from './version.mjs';

// Capture once at startup for a running process. Read again when checking its installation.
export function installedBuild(root) {
  const manifest = 'dist/runtime-manifest.json';
  try {
    const { buildId } = JSON.parse(readFileSync(join(root, manifest), 'utf8'));
    if (typeof buildId !== 'string' || !buildId.trim()) throw Error('缺少 buildId');
    return { buildId, manifest };
  } catch (error) {
    if (error.code !== 'ENOENT') return { buildId: null, manifest, detail: error.message };
  }
  const legacy = 'dist/build-manifest.json';
  try {
    const bytes = readFileSync(join(root, legacy));
    const hashes = JSON.parse(bytes);
    if (typeof hashes?.['dist/server.cjs'] !== 'string') throw Error('缺少 dist/server.cjs 的摘要');
    return { buildId: 'legacy-sha256:' + createHash('sha256').update(bytes).digest('hex'), manifest: legacy };
  } catch (error) {
    return { buildId: null, manifest: legacy, detail: error.code === 'ENOENT' ? '缺少构建清单' : error.message };
  }
}

const protocol = { name: 'relay-worker', min: 1, max: 13 };
const capabilities = role => [role === 'mcp' ? 'relay_health' : 'health', 'inspect.acknowledge', 'adopt.scope', 'dispatch.worktree',
  'inspect.waitForUser', 'control.resumeIntent', 'control.waitForMerge', 'board.workspaceHost', 'notice.replyRoute', 'inspect.items',
  'dispatch.inputFiles', 'control.items', 'dispatch.astra63', 'discuss.model', 'discuss.effort', 'effort.persistent',
  'discussion.replyFile', 'inspect.replyOffset', 'execution.replyFile', 'inspect.diffReplyKey', 'dependency.fullText', 'desktop.linkedWorktree', 'terminal.local'];

export function runningRuntime(root, role) {
  return { ...installedBuild(root), version, protocol, capabilities: capabilities(role) };
}

// Send one read-only frame accepted by both generations of the worker socket protocol.
export function probeWorker(path, signal) {
  return new Promise(resolve => {
    const socket = net.createConnection(path);
    let input = '';
    const finish = observation => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.destroy();
      resolve(observation);
    };
    const abort = () => finish({ status: 'unavailable', detail: '诊断请求已取消' });
    const timer = setTimeout(() => finish({ status: 'unavailable', detail: '后台组件未及时响应 health' }), 1500);
    socket.on('error', error => finish({
      status: ['ENOENT', 'ECONNREFUSED'].includes(error.code) ? 'offline' : 'unavailable', detail: error.message,
    }));
    socket.once('connect', () => socket.write('{"method":"health","args":{}}\n'));
    socket.once('close', () => finish({ status: 'unavailable', detail: '未收到完整的 health 响应' }));
    socket.setEncoding('utf8');
    socket.on('data', part => {
      input += part;
      if (input.length > 65536) return finish({ status: 'unavailable', detail: 'health 响应过大' });
      const end = input.indexOf('\n');
      if (end < 0) return;
      try {
        const response = JSON.parse(input.slice(0, end));
        if (response.error === '未知方法。') return finish({ status: 'legacy' });
        if (response.error) throw Error(response.error);
        if (!validRuntime(response.result)) throw Error('后台组件返回的 health 格式异常');
        finish({ runtime: response.result });
      } catch (error) { finish({ status: 'unavailable', detail: error.message }); }
    });
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

function validRuntime(runtime) {
  return runtime && (runtime.buildId === null || typeof runtime.buildId === 'string' && runtime.buildId.length > 0) &&
    typeof runtime.protocol?.name === 'string' && Number.isInteger(runtime.protocol.min) &&
    Number.isInteger(runtime.protocol.max) && runtime.protocol.max >= runtime.protocol.min &&
    Array.isArray(runtime.capabilities) && runtime.capabilities.every(capability => typeof capability === 'string') &&
    (runtime.mcpProtocolVersions === undefined ||
     Array.isArray(runtime.mcpProtocolVersions) && runtime.mcpProtocolVersions.every(value => typeof value === 'string'));
}

// Input must come from the host's running stdio MCP. Starting a new MCP here would hide stale sessions.
export function hostObservation(packet) {
  const result = packet?.result ?? packet;
  const report = result?.structuredContent ?? result;
  if (validRuntime(report?.mcp))
    return { runtime: report.mcp, observedAt: report.observedAt };
  if (Array.isArray(result?.tools) && result.tools.some(tool => tool?.name === 'relay_dispatch')) {
    if (!result.nextCursor && !result.tools.some(tool => tool?.name === 'relay_health')) return { status: 'legacy' };
    return { status: 'unobserved', detail: '请在宿主调用 relay_health 读取运行构建' };
  }
  throw Error('需要宿主 relay_health 的结构化结果或 Relay 的 tools/list 响应');
}

export function diagnoseRuntime(role, installed, observation) {
  const runtime = observation.runtime;
  let { status, detail } = observation;
  if (runtime) {
    status = !runtime.buildId || !installed.buildId ? 'unknown' :
      runtime.buildId === installed.buildId ? 'current' : 'stale';
    if (status === 'current') {
      const problems = [];
      const actual = runtime.protocol;
      if (actual.name !== protocol.name || actual.min !== protocol.min || actual.max !== protocol.max)
        problems.push(`预期协议 ${protocol.name} v${protocol.min}–v${protocol.max}`);
      const missing = capabilities(role).filter(capability => !runtime.capabilities.includes(capability));
      if (missing.length) problems.push('缺少能力 ' + missing.join(', '));
      if (problems.length) { status = 'incompatible'; detail = problems.join(' · '); }
    }
  }
  const reload = role === 'worker' ? '重启 codex-relay/events 后台组件后复查。' : '重新连接当前宿主的 Relay MCP 后复查。';
  const advice = {
    current: '运行构建与磁盘清单一致。',
    stale: '运行构建与磁盘清单不同。' + reload,
    legacy: '运行中的组件缺少 health 能力。' + reload,
    incompatible: '请核对该组件的安装文件。' + reload,
    offline: '后台组件未监听。请启用 codex-relay/events 并打开项目。',
    unavailable: '请检查后台组件的日志和套接字权限。',
    unknown: '请核对安装目录的构建清单。',
    unobserved: '请将宿主 relay_health 的结果传给 doctor --mcp-health；旧版可提供完整的 tools/list 响应。',
  };
  return { ...runtime, status, ...(detail ? { detail } : {}), advice: advice[status] };
}
