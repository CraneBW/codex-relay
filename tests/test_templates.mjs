import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listTemplates, loadTemplates, renderTemplate, templateSnapshot } from '../src/templates.mjs';

const configured = data => ({ CODEX_RELAY_TEMPLATES: JSON.stringify(data) });
const builtins = loadTemplates({ env: configured([]) });

test('builtins resolve by ID, Chinese name and alias with the documented defaults', () => {
  const summaries = builtins.list();
  assert.deepEqual(summaries.map(({ id, name, mode, difficulty, worktree }) => [id, name, mode, difficulty, worktree]), [
    ['fix-tests', '修失败测试', 'write', 'standard', false],
    ['add-tests', '补充测试', 'write', 'standard', false],
    ['code-review', '代码审查', 'read', 'hard', false],
    ['bugfix', '缺陷排查与修复', 'write', 'standard', false],
  ]);
  for (const { id, name, description, promptHint } of summaries) {
    const task = renderTemplate({ template: ' ' + id.toUpperCase() + ' ' }, builtins);
    assert.deepEqual([task.template, task.title], [id, name]);
    assert.equal(builtins.find(name).id, id);
    assert(task.acceptanceCriteria.every(item => task.goal.includes(item)));
    assert(task.acceptanceCriteria.length >= 2);
    assert(description && promptHint.includes(id));
  }
  assert.equal(builtins.find('补测试').id, 'add-tests');
  assert.match(renderTemplate({ template: '修复失败测试' }, builtins).goal, /根因.*最小[\s\S]*全量测试/);
  assert.match(renderTemplate({ template: '代码审查' }, builtins).goal, /只读[\s\S]*严重程度[\s\S]*文件行号/);
  assert.throws(() => renderTemplate({ template: 'no-such-template' }, builtins), /未知的任务模板/);
});

test('persistent overrides a template model for this dispatch and keeps the read-only scope', () => {
  const registry = loadTemplates({ env:configured({ 'code-review':{ model:'gpt-6.2-sol', effort:'high' } }) });
  const args = { template:'code-review', effort:'persistent' };
  const task = renderTemplate(args, registry);
  assert.deepEqual([task.model, task.effort, task.mode], ['gpt-6.3-astra','persistent','read']);
  assert.equal(renderTemplate({ ...args, model:'gpt-6-luna' }, registry).model, 'gpt-6-luna');
  assert.equal(renderTemplate({ template:'code-review' }, registry).model, 'gpt-6.2-sol');
});

test('file mapping adds and partially overrides templates, with environment JSON taking priority', t => {
  const home = mkdtempSync(join(tmpdir(), 'relay-templates-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'config');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'codex-relay-templates.json');
  assert.equal(loadTemplates({ home, env: {} }).list().length, 4);
  writeFileSync(file, JSON.stringify({
    'fix-tests': { title: '仓库测试修复', difficulty: 'hard' },
    checks: { name: '核对变更', aliases: ['查变更'], goal: '查变更内容', mode: 'read', promptHint: '用 checks 模板检查变更。' },
  }));
  const registry = loadTemplates({ home, env: {} });
  const fixed = renderTemplate({ template: 'fix-tests' }, registry);
  assert.deepEqual([fixed.title, fixed.difficulty], ['仓库测试修复', 'hard']);
  assert.match(fixed.goal, /根因/);
  assert.equal(registry.find('查变更').id, 'checks');
  assert.deepEqual(registry.list().at(-1), {
    id: 'checks', name: '核对变更', description: '', mode: 'read', difficulty: 'standard', worktree: false,
    promptHint: '用 checks 模板检查变更。',
  });
  const env = configured([{ id: 'quick', name: '快查', goal: '核对状态' }]);
  assert.equal(loadTemplates({ home, env }).find('快查').id, 'quick');
  assert.equal(loadTemplates({ home, env }).find('checks'), undefined);
  writeFileSync(file, '{broken JSON');
  assert.throws(() => loadTemplates({ home, env: {} }), /codex-relay-templates\.json .*有效 JSON/);
});

test('template list caches the file and invalidates on updates, deletion and environment changes', t => {
  const home = mkdtempSync(join(tmpdir(), 'relay-templates-'));
  t.after(() => rmSync(home, { recursive:true, force:true }));
  const dir = join(home, '.gemini', 'config');
  mkdirSync(dir, { recursive:true });
  const file = join(dir, 'codex-relay-templates.json');
  const options = { home, env:{} };
  const missing = templateSnapshot(options);
  assert.equal(templateSnapshot(options), missing);
  writeFileSync(file, '{"checks":{"name":"核对","goal":"核对变更"}}');
  const present = templateSnapshot(options);
  assert.notEqual(present.templatesVersion, missing.templatesVersion);
  assert.equal(templateSnapshot(options), present);
  assert.equal(listTemplates(options).at(-1).name, '核对');
  listTemplates(options).at(-1).name = '副本';
  assert.equal(listTemplates(options).at(-1).name, '核对');
  writeFileSync(file, '{invalid');
  const invalid = templateSnapshot(options);
  assert.match(invalid.templateError, /有效 JSON/);
  assert.equal(templateSnapshot(options), invalid);
  assert.throws(() => listTemplates(options), /有效 JSON/);
  options.env.CODEX_RELAY_TEMPLATES = '{}';
  const override = templateSnapshot(options);
  assert.equal(override.templates.length, 4);
  assert.notEqual(override.templatesVersion, invalid.templatesVersion);
  unlinkSync(file);
  assert.equal(templateSnapshot(options), override);
  delete options.env.CODEX_RELAY_TEMPLATES;
  assert.equal(listTemplates(options).length, 4);
  assert.notEqual(templateSnapshot(options).templatesVersion, override.templatesVersion);
});

test('render merges scope and extra instructions and honors all explicit dispatch overrides', () => {
  const registry = loadTemplates({ env: configured({
    'fix-tests': { worktree: true, model: 'gpt-6.2-astra', effort: 'max' },
  }) });
  const base = renderTemplate({ template: 'fix-tests' }, registry);
  assert.deepEqual([base.model, base.effort, base.worktree], ['gpt-6.2-astra', 'max', true]);
  const actual = renderTemplate({
    template: 'fix-tests', title: '明确标题', goal: '只检查最近一次失败', target: 'tests/api/',
    mode: 'read', difficulty: 'simple', model: 'gpt-6-luna', effort: 'low', worktree: false,
  }, registry);
  assert.deepEqual([actual.title, actual.mode, actual.difficulty, actual.model, actual.effort, actual.worktree],
    ['明确标题', 'read', 'simple', 'gpt-6-luna', 'low', false]);
  assert.match(actual.goal, /任务范围\ntests\/api\/\n\n追加说明\n只检查最近一次失败\n\n验收标准/);
  assert.match(base.goal, /全量测试/);
});

test('invalid config reports source and field without accepting ambiguous aliases', () => {
  const invalid = (data, message) => assert.throws(() => loadTemplates({ env: configured(data) }), message);
  invalid(null, /CODEX_RELAY_TEMPLATES .*数组/);
  invalid([null], /有效且一致的 ID/);
  invalid({ 'fix-tests': { mode: 'read', worktree: true } }, /fix-tests.*worktree/);
  invalid({ 'fix-tests': { acceptanceCriteria: 'test' } }, /fix-tests.*acceptanceCriteria/);
  invalid({ 'fix-tests': { aliases: ['code-review'] } }, /别名.*重复/);
  invalid([{ id: 'fix-tests' }, { id: 'fix-tests' }], /ID fix-tests 重复/);
});
