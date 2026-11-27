import assert from 'node:assert/strict';
import test from 'node:test';
import { astra, codingProfile, luna, sessionPermission, sol, terra } from '../src/models.mjs';
import { delegateBadge, formatDuration, modelBadge, permissionBadge, plainPreview, queueText, stateBadge, worktreeBadge } from '../src/board/ui.mjs';
import { diagnosticEntries, overviewEntries } from '../src/board/content.mjs';
import { diffEntries, hasDiff } from '../src/board/diff.mjs';
import { getRounds } from '../src/board/discussion.mjs';
import { graphLayers } from '../src/board/graph.mjs';
import { parseMarkdown } from '../src/board/markdown.mjs';
import { createStatsDialog, graphStats } from '../src/board/stats.mjs';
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

function mockDom(t, ids) {
  class Node {
    constructor(tag) { this.tag = tag; }
    dataset = {};
    attributes = {};
    children = [];
    events = {};
    classList = { toggle() {} };
    isConnected = true;
    get firstChild() { return this.children[0]; }
    get childNodes() { return this.children; }
    get nextSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1]; }
    get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this.children = []; this.text = String(value); }
    setAttribute(key, value) { this.attributes[key] = value; }
    append(...children) { this.children.push(...children); for (const child of children) child.parent = this; }
    prepend(child) { this.insertBefore(child, this.firstChild); }
    insertBefore(child, before) {
      child.remove();
      child.parent = this;
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    }
    remove() {
      if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    querySelector(query) {
      if (query[0] === '.') return this.children.find(node => node.className?.split(' ').includes(query.slice(1)));
      return this.children.find(node => node.tag === query);
    }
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
    ['document', { createElement: tag => new Node(tag), getElementById: id => elements.get(id) }],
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

test('template dialog lists built-in and custom presets, copies a phrase and reports configuration errors', async t => {
  const { elements, copied } = mockDom(t, ['templates', 'templates-list', 'templates-error', 'templates-toggle', 'templates-close']);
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
  elements.get('templates-close').onclick();
  assert.equal(dialog.open, false);
  render({ templateError: '配置格式错误' });
  assert.equal(elements.get('templates-error').textContent, '配置格式错误');
  assert.equal(list.children.length, 0);
});

const renderEntry = ([, data, render]) => render(data);

test('task, graph and board statistics render telemetry and switch between the filtered and full dataset', t => {
  const { elements } = mockDom(t, ['stats', 'stats-toggle', 'stats-title', 'stats-close', 'stats-scope-label', 'stats-scope', 'stats-content']);
  const usage = { totalTokens: 2000, inputTokens: 1600, cachedInputTokens: 800, cacheWriteInputTokens: 12,
    outputTokens: 400, reasoningOutputTokens: 50, modelContextWindow: 10000 };
  const model = { usage, durationMs: 1000, turns: 2, tasks: 1 };
  const task = { kind: 'discussion', usage, modelUsage: { [astra]: model } };
  const view = renderEntry(diagnosticEntries(task, {}).find(([key]) => key === 'usage'));
  assert.deepEqual(view.children[1].children.map(row => row.textContent), [
    '总 token2,000', '输入 token1,600', '缓存命中800', '缓存写入12', '输出 token400', '推理 token50',
    '上下文窗口占比20%（累计 token ÷ 最近窗口 10,000）',
  ]);
  assert.match(view.children.at(-1).textContent, /Astra Max执行轮次2执行耗时1 秒/);
  const filtered = { total: 1, usage, durationMs: 1000, models: { [astra]: model }, difficulties: { hard: 1 } };
  const global = { ...filtered, total: 3, usage: { totalTokens: 4356 }, durationMs: 68000, difficulties: { hard: 1, complex: 2 } };
  assert.match(graphStats(filtered).textContent, /任务数1总耗时1 秒总 token2,000模型Astra Max 1难度hard 1/);
  const render = createStatsDialog();
  const content = elements.get('stats-content'), scope = elements.get('stats-scope');
  render({ global, filtered }, true);
  elements.get('stats-toggle').onclick();
  assert.equal(elements.get('stats').open, true);
  assert.equal(scope.value, 'filtered');
  assert.match(content.textContent, /Astra Max12,0001 秒Sol00/);
  assert.match(content.textContent, /simple 0browser 0standard 0hard 1exceptional 0/);
  scope.value = 'global';
  scope.onchange();
  assert.match(content.textContent, /任务数3总耗时1 分 8 秒总 token4,356/);
  assert.match(content.textContent, /standard 2/);
  render({ global, filtered }, false);
  assert.equal(elements.get('stats-scope-label').hidden, true);
  elements.get('stats-close').onclick();
  assert.equal(elements.get('stats').open, false);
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

test('Worktree diagnostics and blocked overview expose conflict paths and timeout evidence', t => {
  mockDom(t, []);
  assert.equal(worktreeBadge().textContent, '独立 Worktree');
  const task = { status: 'review', worktree: true, worktreePath: '/tmp/isolated', worktreeBranch: 'codex-relay/task',
    baseCommit: 'abc123', mergeStatus: 'conflict', mergeError: '无法自动合并', conflicts: ['<code>.txt'] };
  const alert = renderEntry(overviewEntries(task, {}).find(([key]) => key === 'worktree-alert'));
  assert.match(alert.textContent, /Worktree 合并冲突无法自动合并冲突文件<code>\.txt/);
  assert.match(alert.textContent, /处理后重新验收/);
  const metadata = renderEntry(diagnosticEntries(task, {}).find(([key]) => key === 'metadata'));
  for (const value of [task.worktreePath, task.worktreeBranch, task.baseCommit, '合并冲突']) assert(metadata.textContent.includes(value));
  for (const [timeoutReason, label] of [
    ['rpc_idle', '无活动超时'], ['command_idle', '命令无输出卡死'], ['turn_timeout', '总耗时超时'],
  ]) {
    const result = { timeoutReason, timeoutMs: 750, evidence: '命令输出 <final>\n' };
    const timeout = renderEntry(overviewEntries({ status: 'blocked', result }, {})[0]);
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
  const latest = getRounds({ status: 'done', discussion, discussionTruncated: false });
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
