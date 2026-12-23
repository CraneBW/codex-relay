import assert from 'node:assert/strict';
import test from 'node:test';
import { astra, astra62, codingProfile, discussionProfile, luna, sessionPermission, sol, terra } from '../src/models.mjs';

test('codingProfile maps difficulties to default models and efforts', () => {
  assert.deepEqual(codingProfile(), { model: sol, effort: 'high', difficulty: 'standard' });
  assert.deepEqual(codingProfile('simple'), { model: luna, effort: 'low', difficulty: 'simple' });
  assert.deepEqual(codingProfile('browser'), { model: terra, effort: 'medium', difficulty: 'browser' });
  assert.deepEqual(codingProfile('hard'), { model: sol, effort: 'xhigh', difficulty: 'hard' });
  assert.deepEqual(codingProfile('exceptional'), { model: sol, effort: 'max', difficulty: 'exceptional' });
  assert.deepEqual(codingProfile('complex'), { model: sol, effort: 'high', difficulty: 'standard' }, 'legacy alias');
});

test('codingProfile overrides and resume inheritance', () => {
  assert.deepEqual(codingProfile(undefined, 'low'), { model: sol, effort: 'low', difficulty: 'standard' });
  assert.deepEqual(codingProfile('simple', undefined, undefined, astra), { model: astra, effort: 'low', difficulty: 'simple' });
  const previous = { model: astra, effort: 'max', difficulty: 'hard' };
  assert.deepEqual(codingProfile(undefined, undefined, previous), previous, 'omitted difficulty keeps the previous values');
  assert.deepEqual(codingProfile('simple', undefined, previous), { model: luna, effort: 'low', difficulty: 'simple' },
    'a new difficulty resets omitted values to its defaults');
  assert.deepEqual(codingProfile(undefined, 'medium', previous), { model: astra, effort: 'medium', difficulty: 'hard' });
  assert.deepEqual(codingProfile('browser', 'ultra'), { model: terra, effort: 'ultra', difficulty: 'browser' });
  assert.throws(() => codingProfile('standard', 'ultra'), /最高为 max/);
  assert.throws(() => codingProfile('standard', 'extreme'), /思考等级/);
  assert.throws(() => codingProfile('standard', undefined, undefined, 'gpt-4'), /编码模型/);
  assert.throws(() => codingProfile('trivial'), /未知的任务难度/);
});

test('Astra 6.3 accepts its advertised efforts and defaults only discussions to max', () => {
  assert.deepEqual(discussionProfile({}), { model:'gpt-6.3-astra', effort:'max', difficulty:null });
  assert.equal(codingProfile(undefined, undefined, undefined, astra).effort, 'high');
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
    const profile = discussionProfile({ effort });
    assert.deepEqual(profile, { model:astra, effort, difficulty:null });
    assert.deepEqual(discussionProfile({}, profile), profile);
    assert.equal(codingProfile('hard', effort, undefined, astra).effort, effort);
  }
  for (const model of [luna, sol, terra, astra62])
    assert.throws(() => codingProfile('standard', 'persistent', undefined, model), /persistent/);
  assert.throws(() => discussionProfile({ model:sol }), /仅支持 Astra/);
  assert.throws(() => discussionProfile({ effort:'extreme' }), /思考等级/);
  assert.throws(() => discussionProfile({ effort:'ultra', model:astra62 }), /最高为 max/);
  assert.throws(() => discussionProfile({ model:astra62 }, { model:astra, effort:'persistent' }), /persistent/);
  assert.equal(discussionProfile({ effort:'low' }, { model:astra62 }).model, astra62);
});

test('persistent selects Astra 6.3 only on request and respects explicit model choices', () => {
  const active = { model:astra, effort:'persistent', difficulty:'hard' };
  assert.deepEqual(codingProfile('hard', 'persistent'), active);
  assert.deepEqual(codingProfile(undefined, 'persistent', codingProfile('hard')), active);
  assert.deepEqual(codingProfile(undefined, undefined, active), active);
  assert.deepEqual(codingProfile('hard', undefined, active), active);
  assert.deepEqual(codingProfile(undefined, 'max', active), { ...active, effort:'max' });
  assert.deepEqual(codingProfile('standard', undefined, active), codingProfile());
  assert.throws(() => codingProfile(undefined, undefined, active, sol), /persistent/);
  const old = { model:astra62, effort:'max', difficulty:null };
  assert.deepEqual(discussionProfile({}, old), old);
  assert.deepEqual(discussionProfile({ effort:'persistent' }, old), { ...active, difficulty:null });
  assert.throws(() => discussionProfile({ model:astra62, effort:'persistent' }), /persistent/);
});

test('sessionPermission resolves presets, overrides and retention', () => {
  const tuple = value => [value.permission, value.sandbox, value.approvalPolicy];
  assert.deepEqual(tuple(sessionPermission({ mode: 'write' })), ['default', 'workspace-write', 'on-request']);
  assert.deepEqual(tuple(sessionPermission({ mode: 'read' })), ['default', 'read-only', 'on-request']);
  assert.deepEqual(tuple(sessionPermission({ mode: 'write', permission: 'auto' })), ['auto', 'workspace-write', 'never']);
  assert.deepEqual(tuple(sessionPermission({ mode: 'read', permission: 'auto' })), ['auto', 'read-only', 'never']);
  assert.deepEqual(tuple(sessionPermission({ mode: 'write', permission: 'full' })), ['full', 'danger-full-access', 'never']);
  assert.deepEqual(tuple(sessionPermission({ mode: 'write', approvalPolicy: 'untrusted' })), ['custom', 'workspace-write', 'untrusted']);
  assert.deepEqual(tuple(sessionPermission({ mode: 'write', sandbox: 'read-only' })), ['custom', 'read-only', 'on-request']);
  const previous = { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  assert.deepEqual(tuple(sessionPermission({ mode: 'write' }, previous)), ['full', 'danger-full-access', 'never'],
    'omitted permission keeps each previous setting');
  assert.deepEqual(tuple(sessionPermission({ mode: 'write', permission: 'default' }, previous)), ['default', 'workspace-write', 'on-request'],
    'an explicit preset resets omitted settings');
  assert.throws(() => sessionPermission({ mode: 'read', permission: 'full' }), /只读任务/);
  assert.throws(() => sessionPermission({ mode: 'read', sandbox: 'workspace-write' }), /只读任务/);
  assert.throws(() => sessionPermission({ mode: 'write', permission: 'root' }), /权限预设/);
  assert.throws(() => sessionPermission({ mode: 'write', sandbox: 'none' }), /沙盒模式/);
  assert.throws(() => sessionPermission({ mode: 'write', approvalPolicy: 'always' }), /审批策略/);
});
