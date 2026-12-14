import { readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codingModels, codingProfile, difficulties, efforts, requestedModel } from './models.mjs';

const builtins = [
  {
    id: 'fix-tests', name: '修失败测试', aliases: ['修复失败测试'],
    description: '定位失败根因，最小修复后运行相关与全量测试。',
    goal: '复核失败输出并定位根因，实施最小且正确的修复。',
    acceptanceCriteria: [
      '说明失败测试、复现命令和根因。',
      '运行相关测试和全量测试，确认通过并报告执行命令、实际输出和改动文件。',
    ],
  },
  {
    id: 'add-tests', name: '补充测试', aliases: ['补测试'],
    description: '补齐边界条件和回归覆盖，验证新增用例。',
    goal: '检查现有测试和目标行为，针对缺失的边界条件和回归场景补充测试。',
    acceptanceCriteria: [
      '列出新增用例覆盖的边界条件、回归场景及预期结果。',
      '运行新增测试及相关测试套件，报告实际命令、输出和改动文件。',
    ],
  },
  {
    id: 'code-review', name: '代码审查', aliases: ['代码评审'], mode: 'read', difficulty: 'hard',
    description: '只读审查正确性、边界条件、并发与安全隐患及可维护性。',
    goal: '审查代码的正确性、边界条件、并发与安全隐患及可维护性。保持只读，勿改动文件。',
    acceptanceCriteria: [
      '按严重程度从高到低列出发现，逐项给出文件行号、触发条件和影响。',
      '若无发现，明确说明已审查的范围和仍待验证的行为。',
    ],
  },
  {
    id: 'bugfix', name: '缺陷排查与修复', aliases: ['修复缺陷', '修复 bug'],
    description: '先复现缺陷，定位根因并验证最小修复。',
    goal: '先复现报告的缺陷，定位根因后实施最小且正确的修复。',
    acceptanceCriteria: [
      '记录复现步骤、预期行为和实际结果。',
      '用原复现步骤和相关回归测试验证修复，报告命令、实际输出及改动文件。',
    ],
  },
];
export const builtinTemplateIds = builtins.map(({ id }) => id).join('、');

const defaults = { mode: 'write', difficulty: 'standard', worktree: false, aliases: [], acceptanceCriteria: [] };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const lookupKey = value => value.trim().toLowerCase();
const validId = /^[a-z0-9][a-z0-9_-]{0,139}$/;
const validText = (value, max) => typeof value === 'string' && !!value.trim() && value.length <= max;

function validate(t) {
  for (const [field, max] of Object.entries({ name: 160, goal: 24000, title: 160, description: 1000, promptHint: 1000 })) {
    if ((['name', 'goal'].includes(field) || t[field] !== undefined) && !validText(t[field], max))
      throw Error(`${field} 必须是 1 至 ${max} 字符的非空字符串。`);
  }
  for (const [field, max] of Object.entries({ aliases: 160, acceptanceCriteria: 2400 })) {
    const values = t[field];
    if (!Array.isArray(values) || values.length > 24 || !values.every(value => validText(value, max)))
      throw Error(`${field} 必须是最多 24 项的非空字符串数组（每项最长 ${max} 字符）。`);
  }
  if (!['write', 'read'].includes(t.mode)) throw Error('mode 必须为 write 或 read。');
  if (!difficulties.includes(t.difficulty)) throw Error('无效的 difficulty。');
  if (typeof t.worktree !== 'boolean' || (t.worktree && t.mode !== 'write'))
    throw Error('worktree 必须是布尔值，且仅 write 模式可为 true。');
  if (t.model !== undefined && !codingModels.includes(t.model)) throw Error('无效的 model。');
  if (t.effort !== undefined && !efforts.includes(t.effort)) throw Error('无效的 effort。');
  codingProfile(t.difficulty, t.effort, undefined, t.model);
  return t;
}

function readOverrides(env, home) {
  const path = join(home, '.gemini', 'config', 'codex-relay-templates.json');
  const source = env.CODEX_RELAY_TEMPLATES?.trim() ? 'CODEX_RELAY_TEMPLATES' : path;
  let raw;
  try { raw = source === path ? readFileSync(path, 'utf8') : env.CODEX_RELAY_TEMPLATES; }
  catch (error) {
    if (error.code === 'ENOENT') return { entries: [], source };
    throw Error(`无法读取任务模板配置 ${source}（${error.code ?? '读取失败'}）。`);
  }
  let data;
  try { data = JSON.parse(raw); } catch { throw Error(`任务模板配置 ${source} 不是有效 JSON。`); }
  if (Array.isArray(data)) return { entries: data.map(item => [item?.id, item]), source };
  if (object(data)) return { entries: Object.entries(data), source };
  throw Error(`任务模板配置 ${source} 必须是数组或以 ID 为键的对象。`);
}

export function loadTemplates({ env = process.env, home = homedir() } = {}) {
  const { entries, source } = readOverrides(env, home);
  const templates = new Map(builtins.map(t => [t.id, { ...defaults, ...t }]));
  const seen = new Set();
  for (const [id, override] of entries) {
    if (!object(override) || typeof id !== 'string' || !validId.test(id) ||
        (override.id !== undefined && override.id !== id)) {
      throw Error(`任务模板配置 ${source} 中每项都需要有效且一致的 ID 和对象值。`);
    }
    if (seen.has(id)) throw Error(`任务模板配置 ${source} 中的 ID ${id} 重复。`);
    seen.add(id);
    try { templates.set(id, validate({ ...defaults, ...templates.get(id), ...override, id })); }
    catch (error) { throw Error(`任务模板配置 ${source} 的 ${id} 无效。${error.message}`); }
  }
  const aliases = new Map();
  for (const t of templates.values()) {
    for (const alias of [t.id, t.name, ...t.aliases].map(lookupKey)) {
      const existing = aliases.get(alias);
      if ((templates.has(alias) && alias !== t.id) || (existing && existing !== t.id))
        throw Error(`任务模板 ${t.id} 的别名「${alias}」重复。请检查 ${source}。`);
      aliases.set(alias, t.id);
    }
  }
  return {
    list: () => [...templates.values()].map(({ id, name, description = '', mode, difficulty, worktree, promptHint }) =>
      ({ id, name, description, mode, difficulty, worktree, promptHint: promptHint ?? `用 ${id} 模板处理当前项目。` })),
    find: key => typeof key === 'string' ? templates.get(aliases.get(lookupKey(key))) : undefined,
  };
}

let cachedList;

export function templateSnapshot({ env = process.env, home = homedir() } = {}) {
  const path = join(home, '.gemini', 'config', 'codex-relay-templates.json');
  const override = env.CODEX_RELAY_TEMPLATES?.trim() ? env.CODEX_RELAY_TEMPLATES : '';
  let file, statError;
  if (!override) {
    try { file = statSync(path, { throwIfNoEntry:false }); }
    catch (error) { statError = error.code ?? '读取失败'; }
  }
  const key = JSON.stringify(override ? [override] :
    [path, file?.mtimeMs, file?.size, file?.ctimeMs, file?.ino, statError]);
  if (cachedList?.key !== key) {
    let templates = [], templateError;
    try {
      if (statError) throw Error(`无法读取任务模板配置 ${path}（${statError}）。`);
      templates = loadTemplates({ env, home }).list();
    } catch (error) { templateError = error.message; }
    cachedList = { key, view:{ templatesVersion:randomUUID(), templates, ...(templateError ? { templateError } : {}) } };
  }
  return cachedList.view;
}

export function listTemplates(options) {
  const { templates, templateError } = templateSnapshot(options);
  if (templateError) throw Error(templateError);
  return templates.map(entry => ({ ...entry }));
}

export function renderTemplate(args, registry = loadTemplates()) {
  const t = registry.find(args.template);
  if (!t) throw Error('未知的任务模板「' + args.template + '」。请用 relay_templates 查看可用 ID。');
  const acceptanceCriteria = [...t.acceptanceCriteria];
  const parts = [t.goal.trim()];
  if (args.target?.trim()) parts.push('任务范围\n' + args.target.trim());
  if (args.goal?.trim()) parts.push('追加说明\n' + args.goal.trim());
  if (acceptanceCriteria.length) parts.push('验收标准\n' + acceptanceCriteria.map(item => '- ' + item.trim()).join('\n'));
  return {
    ...args, template: t.id, title: args.title?.trim() || t.title?.trim() || t.name.trim(),
    goal: parts.join('\n\n'), acceptanceCriteria,
    mode: args.mode ?? t.mode, difficulty: args.difficulty ?? t.difficulty,
    model: requestedModel(args.model, args.effort) ?? t.model, effort: args.effort ?? t.effort, worktree: args.worktree ?? t.worktree,
  };
}
