export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const maxTimerMs = 2147483647;
export const timeoutKeys = ['idleTimeoutMs', 'commandTimeoutMs', 'timeoutMs'];
export function timeoutOptions(args, previous = {}) {
  const options = { ...previous };
  for (const key of timeoutKeys) {
    const value = args[key];
    if (value === undefined) continue;
    const minimum = key === 'timeoutMs' ? 1 : 0;
    if (!Number.isSafeInteger(value) || value < minimum) throw Error(`${key} 必须是${minimum ? '正' : '非负'}整数毫秒。`);
    options[key] = value;
  }
  return options;
}
export function envTimeout(name, fallback) {
  const ms = Number(process.env[name] || fallback);
  return Number.isInteger(ms) && ms >= 0 && ms <= maxTimerMs ? ms : fallback;
}
export function watchdog(ms, expire) {
  if (!ms) return undefined;
  let timer, deadline;
  const arm = () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) expire();
    else timer = setTimeout(arm, Math.min(maxTimerMs, Math.ceil(remaining)));
  };
  const refresh = () => { clearTimeout(timer); deadline = performance.now() + ms; arm(); };
  refresh();
  return { refresh, clear: () => clearTimeout(timer) };
}
export function clearWatchdogs(run) {
  run.idleTimer?.clear(); run.idleTimer = undefined;
  run.totalTimer?.clear(); run.totalTimer = undefined;
  for (const { timer } of run.activeCommands?.values() ?? []) timer?.clear();
  run.activeCommands?.clear();
}
