import { expect, it } from 'vitest';
import { registerPlanningTests, planningTestBindingStatus } from '../../../packages/core/src/application/planning-test-registration.ts';
import { scopedPlanningTaskId } from '../../../packages/core/src/application/planning-task-identities.ts';
import { featureCheckRefs } from '../../../packages/core/src/ports/task-verification-policy.ts';

const template = { checkKey: 'existing', scope: 'module' as const, kind: 'command' as const,
  argv: ['/trusted/node', '/trusted/scoped-check.js', 'existing', 'test/old.test.ts'],
  cwdRef: null, environmentRef: null, timeout: 600000, required: true, requirementRefs: [] };
const policy = { checkDefinitions: [template], fullFallback: { checkRefs: ['existing'] } };
const intents = [{ taskId: 'local', checkRefs: [], moduleRefs: [], impactScope: ['src/speech'],
  intent: { kind: 'new_test' as const, targets: ['test/unit/speech.test.ts'], criteria: ['works'] } }];

it('requires a binding intention for every mapped Task, including legacy candidates', () => {
  expect(() => registerPlanningTests(policy, 'feature', [], { missing: 'actual' }))
    .toThrow('planning_test_binding_missing');
  expect(() => registerPlanningTests(policy, 'feature', intents, { local: 'actual', missing: 'another' }))
    .toThrow('planning_test_binding_missing');
  expect(() => registerPlanningTests(policy, 'feature', [{ taskId: 'local', checkRefs: [], moduleRefs: [], impactScope: [] }],
    { local: 'actual' })).toThrow('planning_test_check_unavailable');
});

it('registers complete legacy references instead of returning without Task bindings', () => {
  const next = registerPlanningTests(policy, 'feature', [{ taskId: 'local', checkRefs: ['existing'], moduleRefs: [], impactScope: [] }],
    { local: 'actual' });
  expect(next.taskChecksByFeature?.feature?.actual).toEqual(['existing']);
});

it('never reports an empty legacy reference list as an available binding', () => {
  expect(planningTestBindingStatus(policy, 'project', 'feature', {
    taskId: 'local', checkRefs: [], moduleRefs: [], impactScope: [],
  })).toBe('registration_required');
});

it('registers new tests with a confirmed runner and actual Task identities without mutating prior policy', () => {
  const next = registerPlanningTests(policy, 'feature', intents, { local: 'actual' });
  const key = next.taskChecksByFeature!.feature!.actual![0]!;
  expect(next.checkDefinitions!.find(check => check.checkKey === key)).toMatchObject({
    argv: ['/trusted/node', '/trusted/scoped-check.js', key, 'test/unit/speech.test.ts'], requirementRefs: ['actual'], required: true,
  });
  expect(featureCheckRefs(next, 'feature')).toContain(key);
  expect(next.fullFallback).toEqual(policy.fullFallback);
  expect(policy).not.toHaveProperty('taskChecksByFeature');
  expect(registerPlanningTests(next, 'feature', intents, { local: 'actual' })).toEqual(next);
});

it('preserves global Feature checks for other Features and binds mixed legacy intentions', () => {
  const next = registerPlanningTests({ ...policy, featureChecks: ['existing'] }, 'feature', [
    ...intents, { taskId: 'legacy', checkRefs: ['existing'], moduleRefs: [], impactScope: [] },
  ], { local: 'actual', legacy: 'legacy-actual' });
  expect(next.featureChecksByFeature).toBeUndefined();
  expect(featureCheckRefs(next, 'other')).toEqual(['existing']);
  expect(next.taskChecksByFeature!.feature!['legacy-actual']).toEqual(['existing']);
});

it('reports registered future tests as available, including remapped candidate Task identities', () => {
  expect(planningTestBindingStatus(policy, 'project', 'feature', intents[0]!)).toBe('registration_required');
  const actual = scopedPlanningTaskId('project', 'feature', 'local');
  const next = registerPlanningTests(policy, 'feature', intents, { local: actual });
  expect(planningTestBindingStatus(next, 'project', 'feature', intents[0]!)).toBe('available');
  expect(planningTestBindingStatus({ ...next, checkDefinitions: [] }, 'project', 'feature', intents[0]!)).toBe('registration_required');
});

it('refuses arbitrary command inference, unsafe targets and conflicting generated identities', () => {
  expect(() => registerPlanningTests({ ...policy, checkDefinitions: [{ ...template, argv: ['node', 'custom.js'] }] },
    'feature', intents, { local: 'actual' })).toThrow('planning_test_runner_not_configured');
  expect(() => registerPlanningTests(policy, 'feature', [{ ...intents[0]!, intent: {
    kind: 'new_test', targets: ['../outside.test.ts'], criteria: ['works'] } }], { local: 'actual' })).toThrow();
  const next = registerPlanningTests(policy, 'feature', intents, { local: 'actual' });
  const key = next.taskChecksByFeature!.feature!.actual![0]!;
  expect(() => registerPlanningTests({ ...next, checkDefinitions: next.checkDefinitions!.map(check =>
    check.checkKey === key ? { ...check, argv: ['node', 'other.js'] } : check) }, 'feature', intents,
    { local: 'actual' })).toThrow('planning_test_check_conflict');
});

it('binds reuse only to eligible confirmed checks and preserves unrelated Feature bindings', () => {
  const next = registerPlanningTests({ ...policy, taskChecksByFeature: { other: { task: ['existing'] } } },
    'feature', [{ taskId: 'local', checkRefs: ['existing'], moduleRefs: [], impactScope: [], intent: { kind: 'reuse' } }], { local: 'actual' });
  expect(next.taskChecksByFeature).toEqual({ other: { task: ['existing'] }, feature: { actual: ['existing'] } });
  expect(() => registerPlanningTests(policy, 'feature', [{ taskId: 'local', checkRefs: ['missing'], moduleRefs: [],
    impactScope: [], intent: { kind: 'reuse' } }], { local: 'actual' })).toThrow('planning_test_check_unavailable');
});
