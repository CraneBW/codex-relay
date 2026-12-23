import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signPayload } from '../src/context-proof.mjs';
import { WorkerClient } from '../src/worker-client.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { probeWorker } from '../src/runtime-health.mjs';

// Older releases have health but no admission control. Check their persisted
// state twice, including immediately before touching the service manager.
export function checkPreviousWorker(data) {
  const db = new DatabaseSync(join(data,'tasks.sqlite'),{readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000');
    if (db.prepare("SELECT 1 FROM tasks WHERE json_extract(body,'$.status') IN ('starting','running','stopping','queued') " +
        "OR json_extract(body,'$.worktreeAcceptance.status')='running' LIMIT 1").get())
      throw Error('旧版仍有活动任务、排队或合并，已保留原后台。请等待完成后重试。');
  } finally { db.close(); }
}

export async function prepareUpgrade(directory,data,expectedService) {
  const socket=join(directory,'events.sock');
  const { status,runtime,detail } = await probeWorker(socket);
  if (status === 'offline' && !expectedService) return;
  if (!runtime) throw Error('无法确认原后台状态，已停止切换。' + (detail || status));
  if ((runtime.service ?? null) !== (expectedService ?? null)) throw Error('此地址由其他服务占用。');
  if (!runtime.capabilities?.includes('worker.prepareUpgrade')) {
    if (expectedService) throw Error('原后台不支持托管切换。');
    checkPreviousWorker(data);
    return { check:()=>checkPreviousWorker(data), close(){} };
  }
  const client = new WorkerClient(socket);
  try {
    const { buildId } = runtime;
    const hostProof = signPayload(join(directory,'context.key'), ['prepare-upgrade',buildId]);
    const ready = await client.request('prepareUpgrade',{buildId,hostProof},AbortSignal.timeout(5000));
    if (!ready?.paused || ready.buildId !== buildId) throw Error('无法确认后台已暂停接单。');
    return { check(){}, close:()=>client.close() };
  } catch (error) { client.close(); throw error; }
}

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
