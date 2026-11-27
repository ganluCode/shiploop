import { expect, it } from 'vitest';
import { buildFeatureCloseoutPlan, buildPredecessorCheckPlan, buildPhaseIntegrationCheckPlan } from '../../../packages/core/src/application/feature-closeout-plan.ts';
import { localTaskChecks, validateConfirmedTaskVerificationPolicy } from '../../../packages/core/src/ports/task-verification-policy.ts';
import { validateSettingsPayload } from '../../../packages/core/src/ports/settings-schema.ts';
import { computeFeatureCheckPolicyDigest } from '../../../packages/core/src/ports/plan-approval-verification.ts';

const check = (checkKey: string, scope: 'module' | 'project') => ({ checkKey, scope, kind: 'command' as const,
  argv: ['node', 'check.mjs', checkKey], cwdRef: null, environmentRef: null, timeout: 1000,
  required: true, requirementRefs: [] });
const policy = { checkDefinitions: [check('unit-a', 'module'), check('unit-b', 'module'), check('all', 'project')],
  fullFallback: { checkRefs: ['all'] }, featureChecks: ['unit-b', 'unit-a'] };

it('requires explicit Phase integration checks and never substitutes the full project fallback', () => {
  expect(buildPhaseIntegrationCheckPlan(policy,'p01',['f1']).status).not.toBe('ready');
  const scoped={...policy,phaseChecksByPhase:{p01:['unit-a']}};
  expect(buildPhaseIntegrationCheckPlan(scoped,'p01',['f1'])).toMatchObject({status:'ready',selectedCheckKeys:['unit-b','unit-a']});
  expect(buildPhaseIntegrationCheckPlan(scoped,'p02',['f1']).status).not.toBe('ready');
  expect(validateSettingsPayload({schemaVersion:2,policies:{verification:scoped}},{operation:'test'}))
    .toMatchObject({policies:{verification:{phaseChecksByPhase:{p01:['unit-a']}}}});
});

it('keeps Phase-only checks out of Task execution and existing scoped Feature approval identity',()=>{
  const scoped={...policy,featureChecksByFeature:{f1:['unit-a']}};
  const extended={...scoped,checkDefinitions:[...scoped.checkDefinitions,check('composition','module')],phaseChecksByPhase:{p01:['composition']}};
  expect(localTaskChecks(extended,'t1').map(item=>item.checkKey)).not.toContain('composition');
  expect(computeFeatureCheckPolicyDigest(extended,{featureId:'f1',taskIds:['t1']}))
    .toBe(computeFeatureCheckPolicyDigest(scoped,{featureId:'f1',taskIds:['t1']}));
  expect(buildPhaseIntegrationCheckPlan(extended,'p01',['f1']).selectedCheckKeys).toEqual(['unit-a','composition']);
});

it('uses only the explicitly approved Feature checks, in their approved order', () => {
  const plan = buildFeatureCloseoutPlan(policy, ['unit-a', 'unit-b']);
  expect(plan.status).toBe('ready');
  expect(plan.selectedCheckKeys).toEqual(['unit-b', 'unit-a']);
  expect(plan.unselectedCheckKeys).toEqual(['all']);
  expect(plan.selectedChecks.map(x => x.argv)).toEqual([['node', 'check.mjs', 'unit-b'], ['node', 'check.mjs', 'unit-a']]);
});

it('never falls back to project tests when Feature scope is absent or invalid', () => {
  const { featureChecks: _, ...old } = policy;
  expect(buildFeatureCloseoutPlan(old)).toMatchObject({ status: 'inconclusive', selectedChecks: [] });
  for (const refs of [[], ['unknown'], ['unit-a', 'unit-a'], ['all']]) {
    expect(() => validateConfirmedTaskVerificationPolicy({ ...policy, featureChecks: refs }, { operation: 'test' })).toThrow();
    expect(buildFeatureCloseoutPlan({ ...policy, featureChecks: refs }, ['unit-a']).selectedChecks).toEqual([]);
  }
});

it('does not run unrelated eligible checks or use the entire allowed list as an implicit scope', () => {
  expect(buildFeatureCloseoutPlan(policy).selectedChecks).toEqual([]);
  expect(buildFeatureCloseoutPlan(policy, ['unit-a']).selectedCheckKeys).toEqual(['unit-a']);
  expect(buildFeatureCloseoutPlan(policy, ['all']).selectedChecks).toEqual([]);
  expect(buildFeatureCloseoutPlan(policy, ['unit-a', 'unit-a']).selectedChecks).toEqual([]);
});

it('retains Feature scope through settings validation and binds it to the approval digest', () => {
  const payload = validateSettingsPayload({ schemaVersion: 2, policies: { verification: policy } }, { operation: 'test' });
  expect(payload).toMatchObject({ policies: { verification: { featureChecks: ['unit-b', 'unit-a'] } } });
  const { featureChecks: _, ...old } = policy;
  expect(computeFeatureCheckPolicyDigest(policy)).not.toBe(computeFeatureCheckPolicyDigest(old));
});

it('selects independent Feature scopes and never borrows another Feature or the legacy default', () => {
  const scoped = { ...policy, featureChecksByFeature: { f1: ['unit-a'], f2: ['unit-b'] } };
  expect(buildFeatureCloseoutPlan(scoped, ['unit-b'], 'f2')).toMatchObject({ status: 'ready', selectedCheckKeys: ['unit-b'] });
  expect(buildFeatureCloseoutPlan(scoped, ['unit-a'], 'f2').selectedChecks).toEqual([]);
  expect(buildFeatureCloseoutPlan(scoped, ['unit-a'], 'missing').selectedChecks).toEqual([]);
  expect(validateSettingsPayload({ schemaVersion: 2, policies: { verification: scoped } }, { operation: 'test' }))
    .toMatchObject({ policies: { verification: { featureChecksByFeature: scoped.featureChecksByFeature } } });
  for (const refs of [[], ['all'], ['unknown'], ['unit-a', 'unit-a']]) {
    expect(() => validateConfirmedTaskVerificationPolicy({ ...policy, featureChecksByFeature: { f1: refs } }, { operation: 'test' })).toThrow();
  }
});

it('checks only delivered predecessors during integration, never future successor tests', () => {
  const scoped = { ...policy, featureChecksByFeature: { f1: ['unit-a'], f2: ['unit-b'] } };
  expect(buildPredecessorCheckPlan(scoped, ['f1'])).toMatchObject({ status: 'ready', selectedCheckKeys: ['unit-a'] });
  expect(buildPredecessorCheckPlan(scoped, ['f1', 'f2']).selectedCheckKeys).toEqual(['unit-a', 'unit-b']);
  expect(buildPredecessorCheckPlan(scoped, ['missing']).status).not.toBe('ready');
});

it('isolates explicit Task bindings, freezes assignments in the approval digest, and uses their Feature union', () => {
  const configured = {
    checkDefinitions: [...policy.checkDefinitions, check('composition', 'module')],
    fullFallback: policy.fullFallback,
    featureChecksByFeature: { f2: ['unit-b'] },
    phaseChecksByPhase: { p01: ['composition'] },
    taskChecksByFeature: { f1: { t1: ['unit-a'] } },
  };
  const validated = validateConfirmedTaskVerificationPolicy(configured, { operation: 'test' });
  expect(localTaskChecks(validated, 't1', 'f1').map(item => item.checkKey)).toEqual(['unit-a']);
  expect(localTaskChecks(validated, 't2', 'f1')).toEqual([]);
  expect(buildFeatureCloseoutPlan(validated, ['unit-a'], 'f1').selectedCheckKeys).toEqual(['unit-a']);
  expect(buildPhaseIntegrationCheckPlan(validated, 'p01', ['f1']).selectedCheckKeys).toEqual(['unit-a', 'composition']);
  const scope = { featureId: 'f1', taskIds: ['t1', 't2'] };
  expect(computeFeatureCheckPolicyDigest(validated, scope)).not.toBe(computeFeatureCheckPolicyDigest({
    ...validated, taskChecksByFeature: { f1: { t2: ['unit-a'] } },
  }, scope));
  for (const checkKey of ['unit-b', 'composition', 'all', 'unknown']) {
    expect(() => validateConfirmedTaskVerificationPolicy({
      ...configured, taskChecksByFeature: { f1: { t1: [checkKey] } },
    }, { operation: 'test' })).toThrow();
  }
});
