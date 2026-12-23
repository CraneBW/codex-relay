import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { probeWorker } from '../src/runtime-health.mjs';

// During bootout launchd can still own the label for a short period. Retry
// only the transient EIO response, then require the intended build to answer.
export async function bootstrapAgent(domain, plist) {
  for (let attempt = 0; ; attempt++) {
    const run = spawnSync('/bin/launchctl', ['bootstrap', domain, plist], { encoding:'utf8' });
    if (run.status === 0) return;
    if (run.status !== 5 || attempt >= 10)
      throw run.error || Error('启动 Relay 后台失败。' + (run.stderr.trim() || run.status));
    await delay(400);
  }
}

export async function waitForWorker(socket, buildId, timeout = 30000) {
  const end = Date.now() + timeout;
  let last;
  do {
    last = await probeWorker(socket);
    if (last.runtime?.buildId === buildId) return;
    await delay(120);
  } while (Date.now() < end);
  throw Error('Relay 后台尚未切换到目标版本。' + (last.runtime?.buildId || last.detail || last.status));
}
