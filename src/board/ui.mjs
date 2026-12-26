import { discussionModels, effortName, luna, modelName, sol, terra } from '../models.mjs';

const relayHost = globalThis.document?.documentElement?.dataset?.relayHost;
export const hostLabel = { dsh:'DSH', 'codex-desktop':'Codex 桌面' }[relayHost] ?? '反重力';
export const $ = id => document.getElementById(id);
export const running = new Set(['running', 'starting', 'stopping']);
export const interrupted = new Set(['blocked', 'waiting_user', 'host']);
export const labels = {
  queued: '排队中', starting: '连接中', running: '执行中', stopping: '正在暂停', blocked: `等待${hostLabel}`,
  host: `${hostLabel}排障`, waiting_user: '等待你回答', review: '等待验收', done: '已完成', cancelled: '已取消', missing: '记录缺失',
};
const discussionLabels = { running: '讨论中', done: '讨论已结束' };
export const queueLabels = {
  upstream: '等待上游验收', upstream_blocked: '上游遇到阻塞', upstream_cancelled: '上游已取消', write_lock: '等待目录写锁',
  awaiting_delegate: '等待子代理认领', concurrency: '等待并发槽位',
};
const modelTones = new Map([...discussionModels.map(id => [id, 'astra']), [sol, 'sol'], [terra, 'terra'], [luna, 'luna']]);
export const taskLabel = task => task.nodeLabel || task.title;
export function statusLabel(task) {
  if (task.kind === 'discussion' && task.status === 'review') return task.delegateOrigin ? '待子代理回应' : '待主对话定夺';
  return (task.kind === 'discussion' && discussionLabels[task.status]) || labels[task.status] || task.status;
}
export const modeLabel = task => task.mode === 'read' ? '只读' : '可写';
export const graphKey = graph => JSON.stringify([graph.origin, graph.graphId]);
export const graphName = graph => graph.graphTitle || graph.graphId;
export const difficultyLabels = { simple:'简单', browser:'浏览器操作', standard:'常规', complex:'常规',
  hard:'复杂', exceptional:'极高', unknown:'未分档' };

export function el(tag, text, classes) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (classes) node.className = classes;
  return node;
}

export function svg(tag, attrs = {}, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text != null) node.textContent = text;
  return node;
}

export function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

export function showStorageIssue(storage) {
  const warning = $('storage-warning');
  const subject = storage?.affectedTasks > 1 ? `${storage.affectedTasks} 项任务的最新预览` : '最新任务预览';
  setText(warning, storage?.degraded ? subject + '尚未保存。' + storage.message : '');
  warning.hidden = !storage?.degraded;
}

export function button(text, classes = 'control') {
  const node = el('button', text, classes);
  node.type = 'button';
  return node;
}

export function stateBadge(task, dotOnly = false) {
  const label = statusLabel(task);
  const node = el('span', dotOnly ? null : label, `state ${task.status || 'missing'}${dotOnly ? ' state-dot' : ''}`);
  if (dotOnly) node.append(el('span', label, 'sr-only'));
  node.title = label;
  return node;
}

export const modelClass = id => 'model-' + (modelTones.get(id) || 'sol');

export function modelBadge(task) {
  const name = modelName(task.model);
  return el('span', [name, effortName(task.effort)].filter(Boolean).join(' · '), 'model-badge ' + modelClass(task.model));
}

export const worktreeBadge = () => el('span', '独立 Worktree', 'worktree-badge');

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return ms + ' 毫秒';
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
  return [hours ? hours + ' 小时' : '', minutes ? minutes + ' 分' : '', seconds % 60 ? seconds % 60 + ' 秒' : ''].filter(Boolean).join(' ');
}

const numbers = new Intl.NumberFormat('zh-CN');
export const formatCount = value => numbers.format(value ?? 0);
const compactNumbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits:1 });
export const formatTokens = value => value >= 1000 ? compactNumbers.format(value / 1000) + 'K' : formatCount(value);
const percentages = new Intl.NumberFormat('zh-CN', { style:'percent', maximumFractionDigits:2 });
export const formatPercent = value => Number.isFinite(value) ? percentages.format(value) : '—';

export function delegateLabel(task) {
  if (task.kind !== 'discussion') return '';
  if (task.awaitingDelegate) return '等待子代理认领';
  if (task.delegateOrigin) return '子代理讨论中';
  return task.status === 'review' ? '待主对话定夺' : '';
}

export function delegateBadge(task) {
  return el('span', delegateLabel(task), `delegate-badge${task.delegateOrigin ? ' delegate-active' : ''}`);
}

export function permissionBadge({ mode, sandbox = mode === 'read' ? 'read-only' : 'workspace-write', approvalPolicy = 'on-request' }) {
  const fullAccess = sandbox === 'danger-full-access';
  const scope = fullAccess ? '完全开放' : sandbox === 'read-only' ? '只读' : '可写';
  const policy = { 'never':'免审批', 'untrusted':'严格审批', 'on-request':fullAccess ? '按需审批' : '' }[approvalPolicy];
  const node = el('span', [scope, policy].filter(Boolean).join(' · '),
    `permission-badge${fullAccess ? ' permission-open' : policy ? ' permission-policy' : ''}`);
  node.title = `${sandbox} · ${approvalPolicy}`;
  return node;
}

export function time(value, style = 'clock') {
  const date = new Date(value);
  const options = style === 'clock' ? { hour:'2-digit', minute:'2-digit', second:'2-digit' }
    : style === 'minutes' ? { hour:'2-digit', minute:'2-digit' }
    : { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' };
  const node = el('time', style === 'exact' ? value : date.toLocaleString('zh-CN', { ...options, hour12:false }));
  node.dateTime = value;
  node.title = value;
  return node;
}

export function plainPreview(value, limit = 125) {
  const text = String(value ?? '')
    .replace(/^\s{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/^\s{0,3}(?:(?:#{1,6}|>|[-+*]|\d+[.)])\s+)+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, '$1')
    .replace(/(`+|\*\*|__|~~|\*)([^\n]+?)\1/g, '$2')
    .replace(/<\/?[a-z][^<>]*>/gi, '')
    .replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit).trimEnd() + '…' : text;
}

export function queueText(task) {
  if (!task.waitInfo) return '';
  const { kind, blockers = [] } = task.waitInfo;
  if (task.waitInfo.scope === 'global') return '等待本机共享并发名额 · 上限 ' + task.waitInfo.limit;
  return [queueLabels[kind] || '等待启动', blockers.map(ref => ref.label).join('、')].filter(Boolean).join(' · ');
}

export function taskLinks(refs, onSelect) {
  const list = el('div', null, 'task-links');
  for (const ref of refs || []) {
    const item = button(null, 'task-link');
    item.append(stateBadge(ref, true), el('span', ref.label), el('span', statusLabel(ref), 'link-state'));
    item.disabled = ref.status === 'missing';
    if (ref.cwd) item.title = (ref.host ? ref.host + ':' : '') + ref.cwd;
    item.onclick = () => onSelect(ref.id);
    list.append(item);
  }
  return list;
}

export function readSetting(key, fallback) {
  try { return JSON.parse(localStorage.getItem(`codex-relay.board.${key}`)) ?? fallback; }
  catch { return fallback; }
}

export function writeSetting(key, value) {
  try { localStorage.setItem(`codex-relay.board.${key}`, JSON.stringify(value)); }
  catch { /* A sandboxed iframe can disable storage. */ }
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const focused = document.activeElement;
    const selection = document.getSelection();
    const ranges = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange());
    const input = el('textarea', null, 'copy-buffer');
    input.value = value;
    input.readOnly = true;
    input.addEventListener('copy', event => {
      if (!event.clipboardData) return;
      event.clipboardData.setData('text/plain', value);
      event.preventDefault();
    }, { once:true });
    (focused?.closest('dialog') || document.body).append(input);
    input.focus({ preventScroll:true });
    input.select();
    try { return document.execCommand('copy'); }
    catch { return false; }
    finally {
      input.remove();
      focused?.focus({ preventScroll:true });
      if (ranges.length) {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
    }
  }
}

export function copyButton(value, subject = '内容') {
  const label = `复制${subject}`;
  const control = button('复制', 'text-control copy');
  control.title = label;
  control.setAttribute('aria-label', label);
  bindCopyButton(control, value, subject);
  return control;
}

export function bindCopyButton(control, value, subject) {
  let reset;
  control.onclick = async () => {
    const copied = await copyText(typeof value === 'function' ? value() : value);
    const feedback = copied ? '已复制' : '复制失败';
    setText(control, feedback);
    $('feedback').textContent = `${subject}${feedback}`;
    clearTimeout(reset);
    reset = setTimeout(() => setText(control, '复制'), 1500);
  };
}

export function openReader(title, value, technical = true, render) {
  const dialog = $('reader');
  setText($('reader-title'), title);
  const body = $('reader-text');
  body.classList.toggle('reader-prose', !technical);
  body.classList.toggle('diff-code', !!render);
  if (render) render(body, value);
  else body.textContent = value;
  const actions = $('reader-actions');
  actions.querySelector('.copy')?.remove();
  actions.prepend(copyButton(value, title));
  $('reader-close').onclick = () => dialog.close();
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('.reader-scroll').scrollTo(0, 0);
}

export function syncChildren(parent, nodes) {
  const next = new Set(nodes);
  for (const child of [...parent.childNodes]) if (!next.has(child)) child.remove();
  let before = parent.firstChild;
  for (const node of nodes) {
    if (node === before) before = before.nextSibling;
    else parent.insertBefore(node, before);
  }
}

const keyed = new WeakMap();
// Board data is read-only. Compare fields directly so large strings and reused subtrees stay intact.
export function sameView(previous, next) {
  if (Object.is(previous, next)) return true;
  if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object' ||
      Array.isArray(previous) !== Array.isArray(next)) return false;
  if (Array.isArray(previous)) {
    if (previous.length !== next.length) return false;
    for (let i = 0; i < previous.length; i++) if (!sameView(previous[i], next[i])) return false;
    return true;
  }
  const keys = Object.keys(previous);
  if (keys.length !== Object.keys(next).length) return false;
  for (const key of keys) if (!Object.hasOwn(next, key) || !sameView(previous[key], next[key])) return false;
  return true;
}

export function patch(parent, entries) {
  const previous = keyed.get(parent) || new Map();
  const next = new Map();
  for (const [key, data, create, update, signature = data] of entries) {
    const old = previous.get(key);
    let node = old?.node;
    if (!old || !sameView(old.signature, signature)) {
      if (node && update) update(node, data);
      else node = create(data);
    }
    next.set(key, { node, signature });
  }
  syncChildren(parent, [...next.values()].map(item => item.node));
  keyed.set(parent, next);
}

export function withKeys(values, identify) {
  const seen = new Map();
  return values.map(value => {
    const key = identify(value);
    const identity = JSON.stringify(key);
    const count = seen.get(identity) || 0;
    seen.set(identity, count + 1);
    return [JSON.stringify([key, count]), value];
  });
}
