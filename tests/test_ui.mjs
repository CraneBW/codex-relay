import assert from 'node:assert/strict';
import test from 'node:test';
import DOMPurify from 'dompurify';
import { astra, astra62, codingProfile, luna, sessionPermission, sol, terra } from '../src/models.mjs';
import {
  delegateBadge, formatDuration, formatTokens, modelBadge, patch, permissionBadge, plainPreview, queueText, showStorageIssue, stateBadge, worktreeBadge,
} from '../src/board/ui.mjs';
import { diagnosticEntries, goalEntry, overviewEntries, recordEntries } from '../src/board/content.mjs';
import { App, applyDocumentTheme, applyHostStyleVariables } from '../src/board/client.mjs';
import { createDetail } from '../src/board/detail.mjs';
import { createNavigation } from '../src/board/navigation.mjs';
import { diffEntries, diffFiles, hasDiff } from '../src/board/diff.mjs';
import { mergeBoard } from '../src/board/snapshot.mjs';
import { discussionEntries, getRounds } from '../src/board/discussion.mjs';
import { graphLayers } from '../src/board/graph.mjs';
import { parseMarkdown, prose } from '../src/board/markdown.mjs';
import { cacheHitRate, createStatsDialog, graphStats } from '../src/board/stats.mjs';
import { createTemplatesDialog } from '../src/board/templates.mjs';

test('coding routes apply explicit overrides and retain or reset previous choices', () => {
  for (const [level, model, effort] of [
    ['simple', luna, 'low'], ['browser', terra, 'medium'], ['standard', sol, 'high'],
    ['hard', sol, 'xhigh'], ['exceptional', sol, 'max'],
  ]) assert.deepEqual(codingProfile(level), { difficulty: level, model, effort });
  assert.deepEqual(codingProfile('complex'), codingProfile());
  const prior = codingProfile('hard', 'ultra', undefined, terra);
  assert.deepEqual(codingProfile(undefined, undefined, prior), prior);
  assert.deepEqual(codingProfile('simple', undefined, prior, astra), { difficulty: 'simple', model: astra, effort: 'low' });
  assert.throws(() => codingProfile(undefined, undefined, prior, sol), /最高为 max/);
  assert.throws(() => codingProfile('constructor'), /未知/);
  assert.throws(() => codingProfile('hard', '', prior), /思考等级/);
  assert.throws(() => codingProfile('hard', 'high', undefined, 'other'), /编码模型/);
});

test('permission presets respect access overrides, previous values and read-only guards', () => {
  const full = { permission: 'full', sandbox: 'danger-full-access', approvalPolicy: 'never' };
  const readAuto = { permission: 'auto', sandbox: 'read-only', approvalPolicy: 'never' };
  assert.deepEqual(sessionPermission({ mode: 'write', permission: 'full' }), full);
  assert.deepEqual(sessionPermission({ mode: 'read', permission: 'auto' }), readAuto);
  assert.deepEqual(sessionPermission({ mode: 'read' }, readAuto), readAuto);
  assert.deepEqual(sessionPermission({ mode: 'write', permission: 'default' }, full), {
    permission: 'default', sandbox: 'workspace-write', approvalPolicy: 'on-request',
  });
  assert.deepEqual(sessionPermission({ mode: 'write', approvalPolicy: 'untrusted' }, full), {
    permission: 'custom', sandbox: 'danger-full-access', approvalPolicy: 'untrusted',
  });
  for (const args of [{ permission: 'full', sandbox: 'read-only' }, { sandbox: 'workspace-write' }, { sandbox: 'danger-full-access' }])
    assert.throws(() => sessionPermission({ mode: 'read', ...args }), /只读任务/);
  for (const field of ['permission', 'sandbox', 'approvalPolicy'])
    assert.throws(() => sessionPermission({ mode: 'write', [field]: 'invalid' }), new RegExp(field));
});

test('status, model, delegation and permission badges emit readable labels', t => {
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElement: tagName => ({ tagName, children: [], append(...nodes) { this.children.push(...nodes); } }),
  } });
  t.after(() => {
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument);
    else delete globalThis.document;
  });
  const discussion = { kind: 'discussion', status: 'review', delegateOrigin: 'child' };
  const dot = stateBadge(discussion, true);
  assert.match(dot.className, /state-dot/);
  assert.equal(dot.children[0].textContent, '待子代理回应');
  assert.equal(stateBadge({ status: 'unknown' }).textContent, 'unknown');
  assert.equal(delegateBadge(discussion).textContent, '子代理讨论中');
  assert.equal(modelBadge({ model: terra, effort: 'ultra' }).textContent, 'Terra · ultra');
  assert.equal(modelBadge({ model: astra, effort: 'high' }).textContent, 'Astra 6.3 · high');
  assert.equal(modelBadge({ model: astra, effort: 'persistent' }).textContent, 'Astra 6.3 · 持续模式');
  assert.equal(modelBadge({ model: astra62, effort: 'max' }).textContent, 'Astra 6.2 · max');
  assert.equal(permissionBadge({ mode: 'read' }).textContent, '只读');
  const open = permissionBadge({ mode: 'write', sandbox: 'danger-full-access', approvalPolicy: 'never' });
  assert.equal(open.textContent, '完全开放 · 免审批');
  assert.match(open.className, /permission-open/);
  assert.equal(permissionBadge({ mode: 'write', approvalPolicy: 'untrusted' }).textContent, '可写 · 严格审批');
});

test('previews, queue reasons and durations handle empty and bounded values', () => {
  assert.equal(plainPreview('# 标题\n> **证据** [链接](https://example.test) <i>尾</i>\n```sh\necho ok\n```'), '标题 证据 链接 尾 echo ok');
  assert.equal(plainPreview('abc def', 4), 'abc…');
  assert.equal(plainPreview(null), '');
  assert.equal(queueText({}), '');
  assert.equal(queueText({ waitInfo: { kind: 'unknown' } }), '等待启动');
  const blockers = [{ label: '任务甲' }, { label: '任务乙' }];
  assert.equal(queueText({ waitInfo: { kind: 'concurrency', blockers } }), '等待并发槽位 · 任务甲、任务乙');
  assert.equal(queueText({ waitInfo: { kind: 'write_lock', blockers } }), '等待目录写锁 · 任务甲、任务乙');
  assert.equal(formatDuration(null), '');
  assert.equal(formatDuration(0), '0 毫秒');
  assert.equal(formatDuration(3661999), '1 小时 1 分 1 秒');
});

test('token labels compact by thousands and cache ratios adapt to separated input counters', () => {
  assert.deepEqual([0, 850, 999, 1000, 12400, 100000, 1250300].map(formatTokens),
    ['0', '850', '999', '1K', '12.4K', '100K', '1,250.3K']);
  assert.equal(cacheHitRate({ inputTokens:1600, cachedInputTokens:800 }), 0.5);
  assert.equal(cacheHitRate({ inputTokens:300, cachedInputTokens:900 }), 0.75);
  assert.equal(cacheHitRate({ inputTokens:200, cachedInputTokens:0 }), 0);
  assert.equal(cacheHitRate({ inputTokens:0, cachedInputTokens:200 }), 1);
  assert.equal(cacheHitRate({ inputTokens:0, cachedInputTokens:0 }), null);
  assert.equal(cacheHitRate({ inputTokens:100 }), null);
  assert.equal(cacheHitRate(), null);
});

function mockDom(t, ids) {
  class Node {
    constructor(tag, namespaceURI) { this.tag = tag; this.namespaceURI = namespaceURI; }
    dataset = {};
    attributes = {};
    children = [];
    events = {};
    classList = { toggle() {}, remove() {} };
    style = { setProperty: (name, value) => { this.style[name] = value; } };
    scrollTop = 0;
    scrollHeight = 300;
    clientHeight = 100;
    isConnected = true;
    get firstChild() { return this.children[0]; }
    get childNodes() { return this.children; }
    get childElementCount() { return this.children.length; }
    get nextSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1]; }
    get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this.children = []; this.text = String(value); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    removeAttribute(key) { delete this.attributes[key]; }
    getBoundingClientRect() { return { top:0, bottom:100 }; }
    contains(node) {
      return !!node && (node === this || this.children.some(child => child.contains(node)));
    }
    append(...children) {
      for (const child of children) {
        if (child.tag === '#fragment') { this.append(...child.children); child.children = []; }
        else { child.remove(); this.children.push(child); child.parent = this; }
      }
    }
    prepend(child) { this.insertBefore(child, this.firstChild); }
    before(child) { this.parent.insertBefore(child, this); }
    cloneNode(deep) {
      const clone = new Node(this.tag, this.namespaceURI);
      for (const key of ['className', 'text', 'target', 'rel', 'referrerPolicy']) clone[key] = this[key];
      clone.attributes = { ...this.attributes };
      if (deep) clone.append(...this.children.map(child => child.cloneNode(true)));
      return clone;
    }
    insertBefore(child, before) {
      child.remove();
      child.parent = this;
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    }
    remove() {
      if (!this.parent) return;
      const index = this.parent.children.indexOf(this);
      if (index >= 0) this.parent.children.splice(index, 1);
      this.parent = undefined;
    }
    replaceChildren(...children) {
      for (const child of this.children) child.parent = undefined;
      this.children = [];
      this.text = '';
      this.append(...children);
    }
    matches(query) {
      if (query[0] === '.') return (this.className ?? this.getAttribute('class'))?.split(' ').includes(query.slice(1));
      if (query === 'a[href]') return this.tag === 'a' && this.getAttribute('href') !== null;
      return this.tag === query;
    }
    querySelectorAll(query) {
      return this.children.flatMap(node => [...(node.matches(query) ? [node] : []), ...node.querySelectorAll(query)]);
    }
    querySelector(query) { return this.querySelectorAll(query)[0]; }
    addEventListener(type, action) { (this.events[type] ??= []).push(action); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    focus() { this.focused = true; }
    scrollIntoView() { this.scrolled = true; }
    scrollTo() {}
  }
  const elements = new Map([...ids, 'feedback'].map(id => [id, new Node(id)]));
  let clipboard;
  for (const [key, value] of [
    ['document', { createElement: tag => new Node(tag), createElementNS: (ns, tag) => new Node(tag, ns),
      createDocumentFragment: () => new Node('#fragment'),
      createTextNode: text => Object.assign(new Node('#text'), { text }), documentElement: new Node('html'),
      getSelection: () => null, addEventListener() {},
      getElementById: id => elements.get(id) }],
    ['navigator', { clipboard: { async writeText(text) { clipboard = text; } } }],
  ]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { elements, node: tag => new Node(tag), copied: () => clipboard };
}

test('workspace picker sends the host with the path and supports older path-only listings', t => {
  const groups = ['active', 'done', 'cancelled'].flatMap(id => ['group', 'list', 'count'].map(part => id + '-' + part));
  const { elements } = mockDom(t, ['app', 'workspace', 'list-scroll', 'filters', 'search', 'workspace-filter',
    'mobile-nav', 'splitter', 'count', 'list-empty', 'pager', 'prev', 'next', 'page', ...groups]);
  globalThis.matchMedia = () => ({ matches:false });
  globalThis.ResizeObserver = class { observe() {} };
  t.after(() => { delete globalThis.matchMedia; delete globalThis.ResizeObserver; });
  const picker = elements.get('workspace-filter');
  Object.defineProperty(picker, 'selectedOptions', { get:() => picker.children.filter(o => o.value === picker.value) });
  elements.get('search').value = '';
  let criteria;
  const nav = createNavigation({ onCriteriaChange:value => { criteria = value; } });
  const listing = { tasks:[], total:4, limit:30, offset:0, workspaces:['/tmp', '/private/tmp'] };
  const locations = [{ host:null, cwd:'/private/tmp' }, { host:'arch', cwd:'/tmp' }, { host:'lab', cwd:'/tmp' }];
  nav.render({ ...listing, workspaceLocations:locations });
  assert.equal(picker.hidden, false);
  const choose = label => {
    picker.value = picker.children.find(o => o.textContent === label).value;
    picker.onchange();
    return [criteria.workspaceHost, criteria.workspace];
  };
  assert.deepEqual(choose('本机:/private/tmp'), [null, '/private/tmp']);
  assert.deepEqual(choose('arch:/tmp'), ['arch', '/tmp']);
  assert.deepEqual(choose('lab:/tmp'), ['lab', '/tmp']);
  nav.render({ ...listing, workspaceLocations:locations.slice(0, 2) });
  assert.equal(picker.selectedOptions[0].textContent, 'lab:/tmp');
  assert.deepEqual(choose('全部工作区'), [undefined, '']);
  nav.render(listing);
  assert.deepEqual(choose('/tmp'), [undefined, '/tmp']);
});

test('MCP Apps client authenticates the parent and handles initialization, calls, notifications and cancellation', async t => {
  mockDom(t, []);
  const sent = [], listeners = new Set();
  const host = { postMessage(message, origin) { sent.push(message); assert.equal(origin, '*'); } };
  globalThis.window = {
    parent:host,
    addEventListener(type, listener) { assert.equal(type, 'message'); listeners.add(listener); },
    removeEventListener(type, listener) { assert.equal(type, 'message'); listeners.delete(listener); },
  };
  t.after(() => { delete globalThis.window; });
  const receive = (message, source = host) => {
    for (const listener of listeners) listener({ source, data:{ jsonrpc:'2.0', ...message } });
  };
  const info = { name:'任务', version:'1.0.0' };
  const app = new App(info);
  const connected = app.connect();
  assert.equal(app.connect(), connected);
  const init = sent[0];
  assert.deepEqual(init, { jsonrpc:'2.0', id:init.id, method:'ui/initialize',
    params:{ protocolVersion:'2026-01-26', appInfo:info, appCapabilities:{} } });
  const result = { protocolVersion:'2026-01-26', hostCapabilities:{ openLinks:{} }, hostContext:{ theme:'dark' } };
  receive({ id:init.id, result }, {});
  receive({ id:init.id, result, jsonrpc:'1.0' });
  assert.equal(app.getHostCapabilities(), undefined);
  receive({ id:init.id, result });
  await connected;
  assert.deepEqual(app.getHostCapabilities(), result.hostCapabilities);
  assert.deepEqual(app.getHostContext(), result.hostContext);
  assert.deepEqual(sent.at(-1), { jsonrpc:'2.0', method:'ui/notifications/initialized' });

  const notifications = [];
  app.ontoolresult = value => notifications.push(value);
  app.onhostcontextchanged = value => notifications.push(value);
  const toolOutput = { content:[], structuredContent:{ total:1 } };
  const contextUpdate = { locale:'zh-CN' };
  receive({ method:'ui/notifications/tool-result', params:toolOutput }, {});
  receive({ method:'ui/notifications/tool-result', params:toolOutput });
  receive({ method:'ui/notifications/host-context-changed', params:contextUpdate });
  assert.deepEqual(notifications, [toolOutput, contextUpdate]);
  assert.deepEqual(app.getHostContext(), { theme:'dark', locale:'zh-CN' });

  const args = { name:'relay_board_changes', arguments:{ includeDiff:false } };
  const call = app.callServerTool(args);
  const { id } = sent.at(-1);
  assert.deepEqual(sent.at(-1), { jsonrpc:'2.0', id, method:'tools/call', params:args });
  receive({ id, result:toolOutput });
  assert.equal(await call, toolOutput);
  const link = app.openLink({ url:'https://example.test' });
  assert.equal(sent.at(-1).method, 'ui/open-link');
  receive({ id:sent.at(-1).id, error:{ code:-32602, message:'无效参数' } });
  await assert.rejects(link, { code:-32602, message:'无效参数' });

  const timeout = app.callServerTool(args, { timeout:20 });
  const timedOutId = sent.at(-1).id;
  const timedOut = assert.rejects(timeout, { name:'TimeoutError' });
  t.mock.timers.tick(20);
  await timedOut;
  assert.equal(sent.at(-1).method, 'notifications/cancelled');
  assert.equal(sent.at(-1).params.requestId, timedOutId);

  const controller = new AbortController();
  const aborted = assert.rejects(app.callServerTool(args, { signal:controller.signal }), { name:'AbortError' });
  const abortedId = sent.at(-1).id;
  controller.abort();
  await aborted;
  assert.equal(sent.at(-1).method, 'notifications/cancelled');
  assert.equal(sent.at(-1).params.requestId, abortedId);
  receive({ id:abortedId, result:toolOutput });
  const count = sent.length;
  await assert.rejects(app.callServerTool(args, { signal:controller.signal }), { name:'AbortError' });
  assert.equal(sent.length, count);

  receive({ id:'ping', method:'ping' });
  assert.deepEqual(sent.at(-1), { jsonrpc:'2.0', id:'ping', result:{} });
  receive({ id:'end', method:'ui/resource-teardown' });
  assert.deepEqual(sent.at(-1), { jsonrpc:'2.0', id:'end', result:{} });
  assert.equal(listeners.size, 0);
});

test('host theme and CSS custom properties are applied to the document or provided element', t => {
  const { node } = mockDom(t, []);
  const root = document.documentElement;
  applyDocumentTheme('dark');
  applyDocumentTheme('invalid');
  assert.equal(root.getAttribute('data-theme'), 'dark');
  assert.equal(root.style.colorScheme, 'dark');
  applyDocumentTheme('light');
  applyHostStyleVariables({ '--color-text-primary':'#171717', '--missing':undefined, display:'none' });
  const child = node('div');
  applyHostStyleVariables({ '--font-sans':'system-ui' }, child);
  assert.equal(root.style.colorScheme, 'light');
  assert.equal(root.style['--color-text-primary'], '#171717');
  assert.equal(root.style['--missing'], undefined);
  assert.equal(root.style.display, undefined);
  assert.equal(child.style['--font-sans'], 'system-ui');
});

test('board shows and clears storage failures independently of connection errors', t => {
  const { elements } = mockDom(t, ['error', 'storage-warning']);
  const warning = elements.get('storage-warning'), error = elements.get('error');
  error.textContent = 'connection error';
  showStorageIssue({ degraded:true, message:'database is locked' });
  assert.equal(warning.hidden, false);
  assert.match(warning.textContent, /预览尚未保存.*database is locked/);
  showStorageIssue({ degraded:true, affectedTasks:2, message:'database is locked' });
  assert.match(warning.textContent, /2 项任务的最新预览尚未保存/);
  showStorageIssue();
  assert.equal(warning.hidden, true);
  assert.equal(warning.textContent, '');
  assert.equal(error.textContent, 'connection error');
});

test('template dialog lists built-in and custom presets, copies a phrase and reports configuration errors', async t => {
  const { elements, copied } = mockDom(t, ['templates', 'templates-list', 'templates-error', 'templates-toggle', 'templates-close', 'templates-persistent']);
  const render = createTemplatesDialog();
  const promptHint = '用 custom-fix 模板处理当前项目。';
  const preset = { id: 'custom-fix', name: '隔离修复', description: '审查当前变更',
    mode: 'write', difficulty: 'hard', worktree: true, promptHint };
  render({ templates: [{ ...preset, id: 'code-review', mode: 'read', worktree: false }, preset] });
  const list = elements.get('templates-list');
  const dialog = elements.get('templates');
  assert.equal(elements.get('templates-toggle').hidden, false);
  elements.get('templates-toggle').onclick();
  assert.equal(dialog.open, true);
  assert.equal(list.children.length, 2);
  assert.match(list.children[0].textContent, /code-review只读推荐难度 hardWorktree 关闭/);
  const row = list.children[1];
  const [heading, metadata, description, hint] = row.children;
  const [name, copy] = heading.children;
  assert.equal(name.textContent, '隔离修复');
  assert.deepEqual(metadata.children.map(child => child.textContent), ['custom-fix', '可写', '推荐难度 hard', '独立 Worktree']);
  assert.equal(description.textContent, '审查当前变更');
  assert.equal(hint.textContent, promptHint);
  await copy.onclick();
  assert.equal(copied(), promptHint);
  assert.equal(copy.textContent, '已复制');
  t.mock.timers.tick(1500);
  assert.equal(copy.textContent, '复制');
  const persistent = elements.get('templates-persistent');
  assert.equal(persistent.checked, false);
  persistent.checked = true;
  persistent.onchange();
  const enhanced = list.children[1];
  await enhanced.children[0].children[1].onclick();
  assert.equal(copied(), enhanced.children.at(-1).textContent);
  assert.ok(copied().startsWith(promptHint));
  assert.match(copied(), /Astra 6\.3 持续模式.*effort=persistent/);
  assert.equal(preset.promptHint, promptHint);
  elements.get('templates-close').onclick();
  elements.get('templates-toggle').onclick();
  assert.equal(persistent.checked, false);
  await list.children[1].children[0].children[1].onclick();
  assert.equal(copied(), promptHint);
  elements.get('templates-close').onclick();
  assert.equal(dialog.open, false);
  render({ templateError: '配置格式错误' });
  assert.equal(elements.get('templates-error').textContent, '配置格式错误');
  assert.equal(list.children.length, 0);
});

const renderEntry = ([, data, render]) => render(data);

test('partial board results keep the acknowledged listing and diff while replacing stale template errors', () => {
  const oldTask = { id:'one', diffKey:'key', diff:'-before\n+after' };
  const base = { tasks:[{ id:'one' }], graphs:[], stats:{}, workspaces:[], workspaceLocations:[{ host:'arch', cwd:'/tmp' }], hasGraphs:false, filteredTotal:1,
    templates:[], templatesVersion:'old', templateError:'bad configuration', selected:oldTask };
  const incoming = { revision:'same', templates:[{ id:'new' }], templatesVersion:'new',
    selected:{ id:'one', current:'running', diffKey:'key', diffUnchanged:true } };
  const merged = mergeBoard(base, incoming, oldTask);
  assert.equal(merged.tasks, base.tasks);
  assert.equal(merged.graphs, base.graphs);
  assert.equal(merged.stats, base.stats);
  assert.equal(merged.workspaceLocations, base.workspaceLocations);
  assert.equal(merged.selected.diff, oldTask.diff);
  assert.equal(merged.selected.current, 'running');
  assert.equal(Object.hasOwn(merged.selected, 'diffUnchanged'), false);
  assert.equal(merged.templateError, undefined);
  assert.throws(() => mergeBoard(base, incoming, { ...oldTask, id:'other' }), /失去同步/);
  const full = { ...base, tasks:[], selected:null };
  delete full.templates;
  delete full.templatesVersion;
  assert.equal(mergeBoard(merged, full).templates, merged.templates);
  assert.equal(mergeBoard(merged, full).tasks, full.tasks);
});

test('deferred Diff only reuses a complete body for the same task and Diff key', () => {
  const selected = { id:'one', diffKey:'key', diffDeferred:true, detailVersion:'v1' };
  const incoming = { tasks:[], selected };
  const full = { id:selected.id, diffKey:selected.diffKey, diff:'-old\n+new' };
  assert.deepEqual(mergeBoard(null, incoming).selected, selected);
  for (const stale of [{ ...full, id:'two' }, { ...full, diffKey:'other' }, { ...full, diff:undefined }]) {
    assert.deepEqual(mergeBoard(null, incoming, stale).selected, selected);
  }
  assert.deepEqual(mergeBoard(null, incoming, full).selected, { ...full, detailVersion:'v1' });
  assert.equal(mergeBoard(null, { ...incoming, selected:full }).selected, full);
});

function mockDetail(t, onNeedDiff, onDiscussionWindow) {
  const { elements } = mockDom(t, ['detail-scroll', 'detail-content', 'tabs', 'new-activity',
    'task-head', 'task-title', 'task-badges', 'task-meta']);
  return {
    detail:createDetail({ onNeedDiff, onDiscussionWindow }),
    panel:elements.get('detail-content'),
    scroll:elements.get('detail-scroll'),
    switchTab:id => elements.get('tabs').children.find(control => control.dataset.tab === id).onclick(),
  };
}

test('detail requests deferred Diff when opening its tab and upgrades the same detail version', t => {
  const requests = [];
  const { detail, panel, switchTab } = mockDetail(t, id => requests.push({ id, includeDiff:detail.needsDiff() }));
  const task = { id:'one', title:'任务', status:'done', diffDeferred:true, diffKey:'key', detailVersion:'v1',
    changedFiles:[{ path:'a.txt', additions:1, deletions:1 }] };
  detail.render({ id:task.id, task });
  assert.equal(detail.needsDiff(), false);
  assert.deepEqual(requests, []);
  switchTab('diff');
  assert.equal(detail.needsDiff(), true);
  assert.equal(panel.textContent, '正在读取变更 Diff…');
  assert.deepEqual(requests, [{ id:'one', includeDiff:true }]);
  const diff = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
  detail.render({ id:task.id, task:{ ...task, diffDeferred:undefined, diff } });
  assert.equal(panel.querySelector('pre').textContent, diff);
  assert.equal(requests.length, 1);
  switchTab('overview');
  assert.equal(detail.needsDiff(), false);
  assert.equal(detail.needsDiff('other'), false);
  detail.render({ id:task.id, task:{ ...task, diffKey:'new-key', changedFiles:[] } });
  assert.equal(detail.needsDiff(), true);
  assert.equal(requests.length, 1);
});

test('detail remounts cached tab trees with scroll positions and patches changed or evicted views', t => {
  const { detail, panel, scroll, switchTab } = mockDetail(t);
  const task = { id:'one', title:'任务', status:'done', detailVersion:'v1', goal:'先核对原始资料' };
  detail.render({ id:task.id, task });
  const overview = panel.firstChild;
  scroll.scrollTop = 37;
  switchTab('goal');
  const goal = panel.firstChild;
  const paragraph = goal.querySelector('.prose').firstChild;
  scroll.scrollTop = 82;
  switchTab('overview');
  assert.equal(panel.firstChild, overview);
  assert.equal(scroll.scrollTop, 37);
  switchTab('goal');
  assert.equal(panel.firstChild, goal);
  assert.equal(goal.querySelector('.prose').firstChild, paragraph);
  assert.equal(scroll.scrollTop, 82);
  detail.render({ id:'two', task:{ ...task, id:'two' } });
  detail.render({ id:task.id, task:{ ...task, detailVersion:'v2', goal:'更新后核对原始资料' } });
  assert.equal(panel.firstChild, goal);
  assert.notEqual(goal.querySelector('.prose').firstChild, paragraph);
  assert.match(goal.textContent, /更新后核对原始资料/);
  for (let i = 0; i < 12; i++) detail.render({ id:'next-' + i, task:{ ...task, id:'next-' + i } });
  detail.render({ id:task.id, task });
  assert.notEqual(panel.firstChild, goal);
  assert.equal(scroll.scrollTop, 0);
});

test('large Diff appends in batches, cancels on Tab switch and resumes cached nodes', t => {
  const { detail, panel, switchTab } = mockDetail(t);
  const frames = [];
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  t.after(() => { delete globalThis.requestAnimationFrame; });
  const content = Array.from({ length:1100 }, (_, i) => `-old ${i}\n+new ${i}\n`).join('');
  const diff = '--- a/a.txt\n+++ b/a.txt\n@@ -1,1100 +1,1100 @@\n' + content;
  const task = { id:'chunked', title:'大 Diff', status:'done', diff, changedFiles:[{ path:'a.txt' }] };
  detail.render({ id:task.id, task });
  switchTab('diff');
  const pre = panel.querySelector('pre');
  const first = pre.firstChild;
  const firstBatch = pre.textContent;
  assert.ok(firstBatch.length > 0 && firstBatch.length < diff.length);
  assert.equal(frames.length, 1);
  switchTab('overview');
  frames.shift()();
  assert.equal(pre.textContent, firstBatch);
  switchTab('diff');
  assert.equal(panel.querySelector('pre'), pre);
  assert.equal(pre.firstChild, first);
  assert.ok(pre.textContent.length > firstBatch.length);
  while (frames.length) frames.shift()();
  assert.equal(pre.textContent, diff);
  assert.equal(pre.querySelectorAll('.add').length, 1100);
  assert.equal(pre.querySelectorAll('.delete').length, 1100);
  delete globalThis.requestAnimationFrame;
  const another = { ...task, id:'no-raf' };
  detail.render({ id:another.id, task:another });
  switchTab('diff');
  assert.equal(panel.querySelector('pre').textContent, diff);
});

test('patch can retain nodes across large immutable payloads using an explicit signature', t => {
  const { node } = mockDom(t, []);
  const root = node('div');
  const build = text => { const child = node('p'); child.textContent = text; return child; };
  patch(root, [['record', 'x'.repeat(131072), build, undefined, 'v1']]);
  const first = root.firstChild;
  patch(root, [['record', 'changed transport data', build, undefined, 'v1']]);
  assert.equal(root.firstChild, first);
  patch(root, [['record', 'updated content', build, undefined, 'v2']]);
  assert.equal(root.firstChild.textContent, 'updated content');
});

test('markdown cache reuses sanitized content with independent links and copy handlers, then evicts old entries', async t => {
  const { node, copied } = mockDom(t, []);
  const old = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  let sanitizations = 0;
  Object.defineProperty(DOMPurify, 'sanitize', { configurable:true, value:html => {
    sanitizations++;
    const fragment = node('#fragment'), link = node('a'), pre = node('pre');
    link.setAttribute('href', 'https://example.test');
    pre.textContent = html.includes('echo') ? 'echo cache' : '';
    fragment.append(link, pre);
    return fragment;
  } });
  t.after(() => {
    if (old) Object.defineProperty(DOMPurify, 'sanitize', old);
    else delete DOMPurify.sanitize;
  });
  const source = '~~~sh\necho cache\n~~~';
  const first = prose(source), second = prose(source);
  assert.equal(sanitizations, 1);
  assert.notEqual(first, second);
  assert.notEqual(first.querySelector('a'), second.querySelector('a'));
  assert.equal(second.querySelector('a').target, '_blank');
  assert.equal(second.querySelector('a').rel, 'noopener noreferrer');
  await second.querySelector('button').onclick();
  assert.equal(copied(), 'echo cache');
  assert.equal(first.querySelector('button').textContent, '复制');
  for (let i = 0; i < 160; i++) prose('Cache eviction ' + i);
  assert.equal(sanitizations, 1);
  prose(source);
  assert.equal(sanitizations, 2);
});

test('plain paragraphs match Markdown text while HTML and unsafe links go through the sanitizer', t => {
  const { node } = mockDom(t, []);
  const old = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  const calls = [];
  Object.defineProperty(DOMPurify, 'sanitize', { configurable:true, value:(html, policy) => {
    calls.push({ html, policy });
    return node('#fragment');
  } });
  t.after(() => {
    if (old) Object.defineProperty(DOMPurify, 'sanitize', old);
    else delete DOMPurify.sanitize;
  });
  const value = '\n第一段正文\n仍是第一段\n\n第二段正文\n';
  const text = prose(value);
  assert.equal(calls.length, 0);
  assert.deepEqual(text.children.map(child => child.tag), ['p', 'p']);
  assert.equal(text.children.map(child => `<p>${child.textContent}</p>\n`).join(''), parseMarkdown(value, []));
  assert.notEqual(prose(value).firstChild, text.firstChild);
  const dangerous = prose('<img src=x onerror=alert(1)>\n\n[恶意链接](javascript:alert(1))');
  assert.equal(calls.length, 1);
  assert.match(calls[0].html, /onerror/);
  assert.match(calls[0].html, /javascript:/);
  assert.equal(calls[0].policy.ALLOWED_URI_REGEXP.test('javascript:alert(1)'), false);
  assert.equal(calls[0].policy.ALLOWED_TAGS.includes('img'), false);
  assert.equal(calls[0].policy.ALLOWED_ATTR.includes('onerror'), false);
  assert.equal(calls[0].policy.RETURN_DOM_FRAGMENT, true);
  assert.equal(dangerous.children.length, 0);
});

test('task overview shows exact KPI tooltips, disjoint token segments, context thresholds and the queued empty state', t => {
  mockDom(t, []);
  const task = { status:'running', model:astra, effort:'max', turns:3, durationMs:124000, difficulty:'hard',
    contextTokens:12000, modelUsage:{ [astra]:{}, [sol]:{} }, usage:{ totalTokens:12400, inputTokens:10000, cachedInputTokens:6000,
      cacheWriteInputTokens:200, outputTokens:2400, reasoningOutputTokens:400, modelContextWindow:15000 } };
  const running = overviewEntries(task, {});
  assert.deepEqual(running.slice(0, 2).map(([key]) => key), ['task-overview', 'step']);
  const view = renderEntry(running[0]);
  const [model, tokens, cache, elapsed] = view.querySelectorAll('dd');
  assert.match(model.className, /model-astra/);
  assert.equal(model.textContent, 'Astra 6.3max · 3 轮 · 含多模型切换');
  assert.equal(tokens.textContent, '12.4K输入 10K · 输出 2.4K · 推理 400');
  assert.equal(tokens.title, '总 Token 12,400 · 输入 10,000 · 输出 2,400 · 推理 400');
  assert.equal(cache.textContent, '60%命中 6K / 输入 10K');
  assert.equal(elapsed.textContent, '2 分 4 秒执行中 · 复杂');
  const [mix, context] = view.querySelectorAll('svg');
  assert.equal(mix.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.deepEqual(mix.children.map(rect => rect.getAttribute('class')),
    ['stat-fill cache-hit', 'stat-fill input', 'stat-fill cache-write', 'stat-fill output', 'stat-fill reasoning']);
  assert.match(view.textContent, /缓存命中6K未命中输入3.8K缓存写入200常规输出2K推理思考400/);
  assert.equal(context.firstChild.getAttribute('class'), 'stat-fill warning');
  assert.match(view.textContent, /最近上下文 12,000 ÷ 窗口容量 15,000/);
  const usage = { ...task.usage, modelContextWindow:20000 };
  for (const [contextTokens, tone] of [[12999, 'accent'], [13000, 'warning'], [17000, 'negative'], [22000, 'negative']]) {
    const bar = renderEntry(overviewEntries({ ...task, usage, contextTokens }, {})[0]).querySelectorAll('svg')[1].firstChild;
    assert.equal(bar.getAttribute('class'), 'stat-fill ' + tone);
    assert.equal(Number(bar.getAttribute('width')), Math.min(contextTokens / usage.modelContextWindow, 1) * 100);
  }
  const pending = renderEntry(overviewEntries({ status:'queued', model:sol, effort:'high' }, {})[0]);
  assert.match(pending.textContent, /Solhigh · 0 轮.*缓存命中率—.*排队中.*暂无 Token 用量/);
  assert.equal(pending.querySelector('svg'), undefined);
});

test('multi-step tasks show the recent context share and historical tasks have no occupancy bar', t => {
  mockDom(t, []);
  const usage = { totalTokens:2952970, modelContextWindow:475000 };
  const task = { status:'review', usage, modelUsage:{ [sol]:{ usage } } };
  const overview = data => renderEntry(overviewEntries(data, {})[0]);
  const diagnostics = data => renderEntry(diagnosticEntries(data, {}).find(([key]) => key === 'usage'));
  const recent = { ...task, contextTokens:72271, modelUsage:{ [sol]:{ usage, contextTokens:72271 } } };
  const view = overview(recent);
  assert.match(view.textContent, /上下文窗口15\.21%最近上下文 72,271 ÷ 窗口容量 475,000/);
  assert.doesNotMatch(view.textContent, /621/);
  assert.equal(view.querySelectorAll('svg')[1].firstChild.getAttribute('class'), 'stat-fill accent');
  assert.equal(diagnostics(recent).textContent.split('15.21%（最近上下文 72,271 ÷ 窗口容量 475,000）').length - 1, 2);
  assert.match(overview({ ...recent, contextTokens:72272 }).textContent, /上下文窗口15\.22%/);

  for (const contextTokens of [undefined, null, -1, Infinity, NaN]) {
    const history = overview({ ...task, contextTokens });
    assert.match(history.textContent, /上下文窗口—未记录单次上下文 · 窗口容量 475,000/);
    assert.doesNotMatch(history.textContent, /\d+%/);
    assert.equal(history.querySelectorAll('svg').length, 1);
  }
  assert.equal(diagnostics(task).textContent.split('上下文窗口占比—（未记录单次上下文 · 窗口容量 475,000）').length - 1, 2);
  assert.match(overview({ ...task, contextTokens:0 }).textContent, /上下文窗口0%/);
});

test('diagnostics and graph stats retain telemetry while the stats dialog switches scope and trend metric', t => {
  const { elements } = mockDom(t, ['stats', 'stats-toggle', 'stats-title', 'stats-close', 'stats-scope-label', 'stats-scope',
    'stats-summary', 'stats-metric', 'stats-trend', 'stats-content']);
  const usage = { totalTokens: 2000, inputTokens: 1600, cachedInputTokens: 800, cacheWriteInputTokens: 12,
    outputTokens: 400, reasoningOutputTokens: 50, modelContextWindow: 10000 };
  const model = { usage, contextTokens: 900, durationMs: 1000, turns: 2, tasks: 1 };
  const task = { kind: 'discussion', usage, contextTokens: 1000, modelUsage: { [astra]: model } };
  const view = renderEntry(diagnosticEntries(task, {}).find(([key]) => key === 'usage'));
  assert.deepEqual(view.children[1].children.map(row => row.textContent), [
    '总 token2,000', '输入 token1,600', '缓存命中800', '缓存写入12', '输出 token400', '推理 token50',
    '上下文窗口占比10%（最近上下文 1,000 ÷ 窗口容量 10,000）',
  ]);
  assert.match(view.children.at(-1).textContent, /Astra 6\.3执行轮次2执行耗时1 秒.*上下文窗口占比9%（最近上下文 900 ÷ 窗口容量 10,000）/);
  const filtered = { total:1, usage, durationMs:1000, models:{ [astra]:model }, difficulties:{ hard:1 }, statuses:{ review:1 } };
  const global = { ...filtered, total:3, usage:{ totalTokens:4356 }, durationMs:68000, difficulties:{ hard:1, complex:2 },
    statuses:{ review:1, done:1, running:1 } };
  const first = { date:'2026-01-01', total:1, usage };
  const second = { date:'2026-01-05', total:2, usage:{ totalTokens:2356 } };
  const timeline = { filtered:[first], global:[first, second] };
  assert.match(graphStats(filtered).textContent, /任务数1总耗时1 秒总 token2,000模型Astra 6\.3 1难度hard 1/);
  const render = createStatsDialog();
  const content = elements.get('stats-content'), scope = elements.get('stats-scope'), summary = elements.get('stats-summary');
  const trend = elements.get('stats-trend'), metric = elements.get('stats-metric');
  metric.value = 'tokens';
  render({ global, filtered, timeline }, true);
  elements.get('stats-toggle').onclick();
  assert.equal(elements.get('stats').open, true);
  assert.equal(scope.value, 'filtered');
  assert.match(summary.textContent, /任务总数1已完成 0 · 待关注 1 · 进行中 0.*总 Token2K.*50%.*主用模型Astra 6\.3.*总耗时 1 秒 · 2 轮/);
  assert.match(content.textContent, /状态分布等待验收1难度分布简单0浏览器操作0常规0复杂1极高0/);
  assert.equal(content.querySelectorAll('.donut-segment').length, 5);
  assert.equal(content.querySelector('.model-comparison').querySelectorAll('svg').length, 4);
  assert.match(content.querySelector('table').textContent, /模型任务数总 Token缓存命中率耗时Astra 6\.312K50%1 秒/);
  assert.equal(content.querySelector('tbody').children[0].children[2].title, '2,000');
  const firstBar = trend.querySelector('.trend-day');
  assert.equal(firstBar.getAttribute('tabindex'), '0');
  assert.equal(firstBar.querySelector('title').textContent, '2026-01-01 · 1 个任务 · 2,000 Token · 缓存命中率 50%');
  assert.equal(firstBar.querySelectorAll('.stat-fill').length, 5);
  const distributions = content.firstChild;
  metric.value = 'tasks';
  metric.onchange();
  assert.equal(content.firstChild, distributions);
  assert.equal(trend.querySelector('svg').getAttribute('aria-label'), '每日任务数');
  assert.equal(trend.querySelector('.trend-day').querySelectorAll('.stat-fill').length, 1);
  scope.value = 'global';
  scope.onchange();
  assert.match(summary.textContent, /任务总数3已完成 1 · 待关注 1 · 进行中 1.*总 Token4.4K.*总耗时 1 分 8 秒/);
  assert.match(content.textContent, /常规2/);
  assert.equal(trend.querySelectorAll('.trend-day').length, 2);
  assert.match(trend.querySelector('.trend-detail').textContent, /2026-01-05.*缓存命中率 —/);
  trend.querySelectorAll('.trend-day')[0].events.focus[0]();
  assert.match(trend.querySelector('.trend-detail').textContent, /2026-01-01.*缓存命中率 50%/);
  render({ global, filtered }, false);
  assert.match(trend.textContent, /暂无按日统计/);
  assert.equal(elements.get('stats-scope-label').hidden, true);
  elements.get('stats-close').onclick();
  assert.equal(elements.get('stats').open, false);
});

test('daily token trend rounds large ticks and expands the SVG with the label gutter', t => {
  const { elements } = mockDom(t, ['stats', 'stats-toggle', 'stats-title', 'stats-close', 'stats-scope-label', 'stats-scope',
    'stats-summary', 'stats-metric', 'stats-trend', 'stats-content']);
  elements.get('stats-metric').value = 'tokens';
  const render = createStatsDialog();
  elements.get('stats-toggle').onclick();
  let previousX = 0;
  for (const [totalTokens, expected] of [
    [2000, ['0', '500', '1K', '1.5K', '2K']],
    [12400000, ['0', '5,000K', '10,000K', '15,000K']],
    [29529700, ['0', '10,000K', '20,000K', '30,000K']],
    [465000000, ['0', '200,000K', '400,000K', '600,000K']],
    [Number.MAX_SAFE_INTEGER, ['0', '2,500,000,000,000K', '5,000,000,000,000K', '7,500,000,000,000K', '10,000,000,000,000K']],
  ]) {
    render({ timeline: { global: [{ date:'2026-01-01', total:1, usage:{ totalTokens } }] } }, false);
    const chart = elements.get('stats-trend').querySelector('svg');
    const [, , width, height] = chart.getAttribute('viewBox').split(' ').map(Number);
    const ticks = chart.firstChild.querySelectorAll('text');
    assert.deepEqual(ticks.map(tick => tick.textContent), expected);
    const x = Number(ticks[0].getAttribute('x'));
    assert(x >= previousX);
    assert.equal(Number(chart.getAttribute('width')), width);
    assert.equal(width - (x + 7), 262);
    previousX = x;
    for (const tick of ticks) {
      assert.equal(tick.getAttribute('text-anchor'), 'end');
      assert(Number(tick.getAttribute('x')) - tick.textContent.length * 8 >= 7);
      const y = Number(tick.getAttribute('y'));
      assert(y - 10 >= 0 && y + 4 <= height);
    }
  }
});

test('task panels render semantic classes for overview, records, goal and diagnostics', t => {
  mockDom(t, []);
  const context = { state:{ outputs:new Map() } };
  const task = { status:'running', goal:'实现面板修复', current:'正在验证', command:{ id:'check', text:'npm test' },
    events:[{ kind:'command', text:'验证', time:'2026-01-01T00:00:00Z' }] };
  const expectPanels = (entries, panels) => {
    for (const [key, classes] of Object.entries(panels)) {
      const node = renderEntry(entries.find(([id]) => id === key));
      assert(node.matches('.content-block'));
      for (const name of classes) assert(node.matches('.' + name), key + ' uses ' + name);
    }
  };
  expectPanels(overviewEntries(task, context), { 'task-overview':['task-overview'], step:['current-step'],
    'command-check':['command-block'], timeline:['activity-timeline'], goal:['goal-block', 'goal-preview'] });
  expectPanels(recordEntries(task, context), { 'command-check':['command-block'], timeline:['activity-timeline'] });
  expectPanels(goalEntry(task.goal, { discussion:true }), { goal:['goal-block'] });
  expectPanels(overviewEntries({ ...task, status:'queued' }, context), { queue:['queue-block'] });
  expectPanels(overviewEntries({ ...task, status:'blocked' }, context), { interruption:['attention-block'] });
  expectPanels(overviewEntries({ ...task, status:'done', changedFiles:[{ path:'a.txt' }] }, context),
    { 'delivery-result':['delivery-result'], 'review-diff':['review-diff'] });
  expectPanels(diagnosticEntries({ ...task, upstreams:[{ id:'up', label:'前置任务' }], delivery:'sent' }, context),
    { usage:['task-usage'], metadata:['task-metadata'], dependencies:['task-dependencies'], delivery:['delivery-diagnostics'] });
});

test('Codex delivery and its reported evidence stay distinct from actual Antigravity acceptance', t => {
  mockDom(t, []);
  const context = { state:{ outputs:new Map() } };
  const delivered = { kind:'review', text:'Codex 交付', time:'2026-01-01T00:01:00Z' };
  const oldAcceptance = { kind:'accepted', text:'上一轮验收', time:'2026-01-01T00:00:00Z' };
  const task = { status:'review', current:'执行报告', result:{ summary:'功能已交付', evidence:'测试通过' },
    events:[oldAcceptance, delivered] };
  const resultPanel = value => renderEntry(overviewEntries(value, context).find(([key]) => key === 'delivery-result'));
  const pending = resultPanel(task);
  assert.match(pending.textContent, /Codex 已交付 · 等待验收/);
  assert.match(pending.textContent, /Codex 报告的验证结果测试通过/);
  assert.doesNotMatch(pending.textContent, /反重力验收记录|上一轮验收|执行报告/);
  const timeline = renderEntry(recordEntries(task, context).find(([key]) => key === 'timeline'));
  assert.equal(timeline.querySelectorAll('.review').length, 1);
  assert.equal(timeline.querySelectorAll('.ok').length, 1);
  const accepted = { kind:'accepted', text:'原对话逐项复核通过', time:'2026-01-01T00:02:00Z' };
  const finished = resultPanel({ ...task, status:'done', events:[...task.events, accepted] });
  assert.match(finished.textContent, /反重力验收记录原对话逐项复核通过/);
  assert.doesNotMatch(finished.textContent, /等待验收|上一轮验收/);
});

test('overview distinguishes notice delivery, automatic reminders and actual review', t => {
  mockDom(t, []);
  const task = { status:'review', delivery:'sent', result:{ summary:'已交付' } };
  const reminderAt = '2026-01-01T00:02:00Z';
  const startedAt = '2026-01-01T00:04:00Z';
  const overview = (state, key = 'result-handoff') => overviewEntries({ ...task, ...state }, {}).find(([id]) => id === key);
  assert.equal(overview({}), undefined);
  assert.match(renderEntry(overview({ handoffState:'awaiting' })).textContent, /验收进度后台已接收通知，等待负责对话处理/);

  const retry = renderEntry(overview({ handoffState:'retry', handoffReminderAt:reminderAt }));
  assert.match(retry.textContent, /尚未开始处理，已安排再次提醒/);
  assert.equal(retry.querySelector('time').dateTime, reminderAt);

  const delayed = { handoffState:'unacknowledged', handoffError:'429 QUOTA_EXHAUSTED' };
  const warning = renderEntry(overview(delayed));
  assert(warning.matches('.attention-block'));
  assert.match(warning.textContent, /负责对话仍未开始处理/);
  assert.match(warning.textContent, /回到负责这张单的主对话/);
  const diagnostics = renderEntry(diagnosticEntries({ ...task, ...delayed }, {}).find(([id]) => id === 'delivery'));
  assert.match(diagnostics.textContent, /结果通知后台已接收通知/);
  assert.match(diagnostics.textContent, /反重力处理错误.*429 QUOTA_EXHAUSTED/);
  assert.doesNotMatch(diagnostics.textContent, /通知投递错误/);

  const started = { handoffState:'started', handoffStartedAt:startedAt };
  assert.match(renderEntry(overview(started)).textContent, /负责对话已开始处理/);
  assert.equal(renderEntry(overview(started)).querySelector('time').dateTime, startedAt);
  assert.match(renderEntry(overview(started, 'delivery-result')).textContent, /等待验收/);
  assert.doesNotMatch(renderEntry(overview(started, 'delivery-result')).textContent, /反重力验收记录/);
  assert.equal(overview({ ...started, status:'done' }), undefined);
});

test('blocked tasks and Astra discussions display the same handoff with the appropriate action', t => {
  mockDom(t, []);
  const findHandoff = entries => renderEntry(entries.find(([id]) => id === 'result-handoff'));
  const pending = { status:'blocked', delivery:'failed', deliveryError:'assistant unavailable' };
  const panel = findHandoff(overviewEntries(pending, {}));
  assert.match(panel.textContent, /处理进度通知投递失败/);
  assert.doesNotMatch(panel.textContent, /验收/);

  const discussion = { kind:'discussion', status:'review', handoffState:'awaiting', delivery:'sent' };
  const context = { state:{}, onDiscussionWindow() {} };
  assert.match(findHandoff(discussionEntries(discussion, 'discussion', context)).textContent, /主对话审核进度/);
  const delegated = findHandoff(discussionEntries({ ...discussion, delegateOrigin:'child' }, 'discussion', context));
  assert.match(delegated.textContent, /处理进度后台已接收通知/);
  assert.doesNotMatch(delegated.textContent, /主对话审核/);
});

test('Diff index, copy and reader preserve literal unified text and unavailable files', async t => {
  const { elements, node, copied } = mockDom(t, ['reader', 'reader-title', 'reader-text', 'reader-actions', 'reader-close']);
  const dialog = elements.get('reader');
  dialog.append(node('div'));
  dialog.firstChild.className = 'reader-scroll';
  const first = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n--- old\n+++ <img onerror=x>\n';
  const second = '--- /dev/null\n+++ "b/space \\346\\226\\260.txt"\n@@ -0,0 +1 @@\n+new\n';
  const task = { status: 'review', diff: first + second, diffTruncated: true, changedFiles: [
    { path: 'a.txt', kind: 'update', additions: 1, deletions: 1 },
    { path: 'space 新.txt', kind: 'add', additions: 1, deletions: 0 },
    { path: 'more.txt', kind: 'delete', additions: 0, deletions: 2 },
  ] };
  assert.equal(hasDiff({}), false);
  assert.equal(hasDiff({ changedFiles: task.changedFiles }), true);
  let opened;
  for (const status of ['review', 'done']) {
    const view = renderEntry(overviewEntries({ ...task, status }, { showTab: (...args) => { opened = args; } })
      .find(([key]) => key === 'review-diff'));
    assert.match(view.textContent, /3 个改动文件 · \+2 \/ -3 · Diff 已截断/);
    assert.deepEqual(view.querySelector('svg').children.map(rect => rect.getAttribute('width')), ['40', '60']);
    view.children[1].children[1].onclick();
    assert.deepEqual(opened, ['diff', true]);
  }
  const state = { diffFolds: new Map() };
  const [index, a, b, missing] = diffEntries(task, { state }).map(renderEntry);
  for (const block of [a, b, missing]) elements.set(block.id, block);
  assert.match(index.textContent, /Diff 已截断/);
  assert.match(index.textContent, /a\.txt修改\+1-1space 新\.txt新增\+1-0more\.txt删除\+0-2/);
  assert.equal(a.open, true);
  assert.equal(b.open, false);
  index.querySelector('ul').children[1].firstChild.onclick();
  assert.equal(b.open, true);
  assert.equal(b.firstChild.focused, true);
  assert.equal(b.scrolled, true);
  for (const action of b.events.toggle) action();
  assert.equal(b.querySelector('pre').textContent, second);
  assert.equal(state.diffFolds.get('diff-"space 新.txt"'), true);
  assert.match(missing.textContent, /暂无此文件的 Diff 正文/);
  assert.deepEqual(a.querySelector('pre').children.map(child => child.className),
    ['diff-line header', 'diff-line hunk', 'diff-line delete', 'diff-line add']);
  const [copy, read] = a.querySelector('.diff-actions').children;
  await copy.onclick();
  assert.equal(copied(), first);
  read.onclick();
  assert.equal(dialog.open, true);
  const text = elements.get('reader-text');
  assert.equal(text.textContent, first);
  assert.equal(text.children.at(-1).textContent, '+++ <img onerror=x>\n');
});

test('Diff overview and tab can reuse a parsed snapshot across IPC copies and invalidate on real changes', () => {
  const task = { id:'diff-cache', cwd:'/work',
    diff:'--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n',
    changedFiles:[{ path:'a.txt', kind:'update', additions:1, deletions:1 }] };
  const parsed = diffFiles(task);
  assert.equal(diffFiles(structuredClone(task)), parsed);
  assert.equal(diffEntries(task, { state:{} })[1][1][0], parsed[0]);
  assert.notEqual(diffFiles({ ...task, changedFiles:[{ ...task.changedFiles[0], additions:2 }] }), parsed);
  const newText = task.diff.replace('+new', '+yes');
  assert.equal(diffFiles({ ...task, diff:newText })[0].diff, newText);
});

test('Worktree diagnostics and blocked overview expose conflict paths and timeout evidence', t => {
  mockDom(t, []);
  assert.equal(worktreeBadge().textContent, '独立 Worktree');
  const task = { status: 'review', worktree: true, worktreePath: '/tmp/isolated', worktreeBranch: 'codex-relay/task',
    baseCommit: 'abc123', mergeStatus: 'conflict', mergeError: '无法自动合并', conflicts: ['<code>.txt'] };
  const alert = renderEntry(overviewEntries(task, {}).find(([key]) => key === 'worktree-alert'));
  assert.deepEqual(overviewEntries(task, {}).slice(0, 2).map(([key]) => key), ['worktree-alert', 'task-overview']);
  assert.match(alert.textContent, /Worktree 合并冲突无法自动合并冲突文件<code>\.txt/);
  assert.match(alert.textContent, /处理后重新验收/);
  const metadata = renderEntry(diagnosticEntries(task, {}).find(([key]) => key === 'metadata'));
  for (const value of [task.worktreePath, task.worktreeBranch, task.baseCommit, '合并冲突']) assert(metadata.textContent.includes(value));
  for (const [timeoutReason, label] of [
    ['rpc_idle', '无活动超时'], ['command_idle', '命令无输出卡死'], ['turn_timeout', '总耗时超时'],
  ]) {
    const result = { timeoutReason, timeoutMs: 750, evidence: '命令输出 <final>\n' };
    const entries = overviewEntries({ status: 'blocked', result }, {});
    assert.deepEqual(entries.slice(0, 3).map(([key]) => key), ['timeout', 'task-overview', 'interruption']);
    const timeout = renderEntry(entries[0]);
    assert.equal(timeout.firstChild.textContent, label);
    assert.equal(timeout.querySelector('pre').textContent, result.evidence);
    assert.match(timeout.textContent, /触发阈值 750 毫秒/);
  }
});

test('discussion groups consecutive replies, handles partial pages and caps only when indicated', () => {
  const first = { actor: 'main', at: '1', body: '问题' };
  const reply = { speaker: 'Astra Max', at: '2', body: '回复' };
  const follow = { actor: 'subagent', at: '3', body: '追问' };
  const closing = { speaker: '反重力', at: '4', body: '定论' };
  const discussion = [reply, first, reply, reply, follow, reply, reply, closing];
  const latest = getRounds({ status: 'done', discussion, discussionConclusion: closing, discussionTruncated: false });
  assert.equal(latest.final, closing);
  assert.equal(latest.capped, false);
  assert.equal(latest.count, 7);
  assert.deepEqual(latest.rounds.map(round => round.messages.length), [1, 3, 3]);
  const keys = latest.rounds.flatMap(round => round.messages.map(([key]) => key));
  assert.equal(new Set(keys).size, keys.length);
  const older = getRounds({ status: 'done', discussion, discussionOffset: 8, discussionTruncated: true });
  assert.equal(older.final, null);
  assert.equal(older.capped, true);
  assert.equal(older.count, 8);
  assert.equal(getRounds({ status: 'review', discussion }).capped, true);
  assert.deepEqual(getRounds({}), { rounds: [], final: null, capped: false, count: 0 });
});

test('discussion shares the overview, prioritizes warnings and renders classed modules and speaker cards', t => {
  mockDom(t, []);
  const context = { state:{ rounds:new Map(), discussionMode:'recent' } };
  const task = { kind:'discussion', status:'running', model:astra, effort:'max', turns:2, durationMs:2000,
    contextTokens:1250, usage:{ totalTokens:2000, inputTokens:1600, cachedInputTokens:800, outputTokens:400, modelContextWindow:10000 },
    handoff:{ note:'已交接' }, result:{ summary:'本轮答复' }, discussion:[
      { actor:'main', at:'2026-01-01T00:00:00Z', body:'问题' },
      { actor:'subagent', at:'2026-01-01T00:01:00Z', body:'追问' },
      { speaker:'Astra 6.3 · high', at:'2026-01-01T00:02:00Z', body:'本轮答复' },
    ] };
  const entries = discussionEntries(task, 'discussion', context);
  assert.deepEqual(entries.map(([key]) => key), ['task-overview', 'discussion-progress', 'handoff', 'rounds']);
  const [overview, progress, handoff, history] = entries.map(renderEntry);
  assert(overview.matches('.task-overview'));
  assert.equal(overview.firstChild.textContent, '数据概览');
  assert.deepEqual(overview.querySelectorAll('dt').map(node => node.textContent), ['模型', '总 Token', '缓存命中率', '执行耗时']);
  assert.match(overview.textContent, /Astra 6\.3.*2K.*50%.*2 秒讨论中 · 科研讨论.*Token 构成.*上下文窗口12\.5%/);
  assert.equal(overview.querySelectorAll('.stat-track').length, 2);
  assert(progress.matches('.discussion-progress'));
  assert(handoff.matches('.discussion-handoff'));
  assert(history.matches('.discussion-history'));
  assert.equal(history.querySelector('.speaker-astra').querySelector('.model-badge').textContent, 'Astra 6.3 · high');
  assert.doesNotMatch(history.textContent, /Astra Max/);
  assert.deepEqual(history.querySelectorAll('.message').map(message => message.className),
    ['message speaker-main', 'message speaker-subagent', 'message speaker-astra']);
  const done = discussionEntries({ ...task, status:'done' }, 'discussion', context);
  assert.deepEqual(done.map(([key]) => key), ['task-overview', 'consensus', 'handoff', 'rounds']);
  assert(renderEntry(done[1]).matches('.consensus'));
  assert(renderEntry(done.at(-1)).querySelector('.message-source'));
  assert.deepEqual(discussionEntries(task, 'consensus', context).map(([key]) => key), ['consensus', 'handoff']);
  const blocked = discussionEntries({ ...task, status:'blocked', result:{ timeoutReason:'rpc_idle' } }, 'discussion', context);
  assert.deepEqual(blocked.map(([key]) => key), ['timeout', 'interruption', 'task-overview', 'handoff', 'rounds']);
  assert(renderEntry(blocked[0]).matches('.attention-block'));
  assert.deepEqual(discussionEntries({ ...task, discussionOffset:8 }, 'discussion', context).map(([key]) => key), ['handoff', 'rounds']);
});

test('DAG layers handle multiple parents, external nodes, absent parents and cyclic tails', () => {
  const node = (id, ...dependsOn) => ({ id, dependsOn });
  const external = node('external'), root = node('root', 'missing'), branch = node('branch', 'external');
  const join = node('join', 'branch', 'root');
  const acyclic = graphLayers({ nodes: [join, branch, root], externalNodes: [external] });
  assert.deepEqual(acyclic.layers, [[external, root], [branch], [join]]);
  assert.deepEqual(acyclic.parents.get('root'), []);
  assert.deepEqual(acyclic.external, new Set(['external']));
  const left = node('left', 'right'), right = node('right', 'left'), tail = node('tail', 'right');
  assert.deepEqual(graphLayers({ nodes: [root, left, right, tail] }).layers, [[root], [left, right, tail]]);
  assert.deepEqual(graphLayers({ nodes: [] }).layers, []);
});

test('Markdown keeps CJK emphasis and escaped code, isolates math and leaves literals intact', () => {
  const formulas = [];
  const html = parseMarkdown(String.raw`中文**（重点）**接续，\(a+b\) 与 \$HOME 以及 \`$x$\`。`.replaceAll('\\`', '`'), formulas);
  assert.match(html, /中文<strong>（重点）<\/strong>接续/);
  assert.match(html, /<span data-board-math="0"><\/span>/);
  assert.match(html, /\$HOME.*<code>\$x\$<\/code>/);
  assert.deepEqual(formulas.map(({ formula, display }) => [formula, display]), [['a+b', false]]);
  const display = [];
  assert.equal(parseMarkdown('$$a\nb$$', display), '<div data-board-math="0"></div>');
  assert.deepEqual(display.map(({ formula, display }) => [formula, display]), [['a\nb', true]]);
  const literal = [];
  assert.match(parseMarkdown('~~~invalid@tag\n<>& $ENV$\n~~~', literal), /<code>&lt;&gt;&amp; \$ENV\$<\/code>/);
  assert.equal(parseMarkdown('![a < b](https://example.test/x)', literal), '<p>a &lt; b</p>\n');
  assert.deepEqual(literal, []);
});

test('discussion and consensus tabs keep the main veto and the opposing Astra recommendation when paging', t => {
  const { detail, panel, switchTab } = mockDetail(t, undefined, (selected, latest) => {
    assert.equal(selected.id, task.id);
    renderWindow(latest);
  });
  const closing = { actor:'main', speaker:'反重力', body:'否决该方案。需先补齐对照组。', at:'2026-01-01T04:00:00Z' };
  const proposal = { actor:'astra', speaker:'Astra Max', body:'建议直接采用方案', at:'2026-01-01T03:00:00Z' };
  const earlier = { actor:'main', speaker:'反重力', body:'样本是否充分？', at:'2026-01-01T02:00:00Z' };
  const task = { id:'veto', kind:'discussion', title:'评估方案', status:'done',
    discussionConclusion:closing, discussionTotal:3, result:{ summary:proposal.body } };
  function renderWindow(latest) {
    detail.render({ id:task.id, task:{ ...task, discussion:latest ? [proposal, closing] : [earlier],
      discussionOffset:latest ? 0 : 2, discussionTruncated:latest } });
  }
  function checkVerdict() {
    const sections = panel.querySelectorAll('.consensus');
    const mainSection = sections.find(section => section.querySelector('.speaker-main'));
    assert.ok(mainSection, 'the main verdict must appear on each page');
    assert.equal(mainSection.querySelector('h3').textContent, '主对话最终定论');
    assert.ok(!mainSection.textContent.includes(proposal.body));
    const main = mainSection.querySelector('.speaker-main');
    assert.equal(main.querySelector('.model-badge').textContent, '反重力 · 主对话');
    assert.equal(main.querySelector('.prose').textContent, closing.body);
    const astraSection = sections.find(section => section.querySelector('.speaker-astra'));
    assert.ok(astraSection, 'the dissenting recommendation must retain its own author');
    assert.match(astraSection.querySelector('h3').textContent, /Astra Max/);
    const astra = astraSection.querySelector('.speaker-astra');
    assert.equal(astra.querySelector('.prose').textContent, proposal.body);
  }

  renderWindow(true);
  checkVerdict();
  panel.querySelector('.earlier-messages').onclick();
  assert.match(panel.querySelector('.discussion-history').textContent, /样本是否充分/);
  checkVerdict();
  switchTab('consensus');
  checkVerdict();
  switchTab('discussion');
  panel.querySelector('.latest-messages').onclick();
  checkVerdict();
  switchTab('consensus');
  checkVerdict();
});

test('discussion without a main conclusion attributes the result to Astra and leaves a main question in history', t => {
  const { detail, panel, switchTab } = mockDetail(t);
  const question = { actor:'main', speaker:'反重力', body:'还有什么其他解释？', at:'2026-01-01T02:00:00Z' };
  const task = { id:'astra-only', kind:'discussion', title:'评估方案', status:'done', discussion:[question],
    discussionConclusion:null, discussionTruncated:false, result:{ summary:'有样本偏差的可能' } };
  detail.render({ id:task.id, task });
  const history = panel.querySelector('.discussion-history');
  assert.ok(history, 'an ordinary question belongs in the discussion history');
  assert.equal(history.querySelector('.speaker-main').querySelector('.prose').textContent, question.body);
  for (const tab of ['discussion', 'consensus']) {
    switchTab(tab);
    const consensus = panel.querySelector('.consensus');
    assert.doesNotMatch(consensus.textContent, /主对话最终定论/);
    assert.ok(!consensus.querySelector('.speaker-main'));
    const astra = consensus.querySelector('.speaker-astra');
    assert.match(astra.textContent, /Astra Max/);
    assert.equal(astra.querySelector('.prose').textContent, task.result.summary);
  }
});
