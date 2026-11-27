import { expect, it } from 'vitest';
import { buildFinalizationVerificationPlan } from '../../../packages/core/src/application/finalization-node-verifier.ts';
const check = (checkKey: string) => ({ checkKey, scope: 'task', kind: 'command', argv: ['node', '--test'],
  cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] });
const policy = { checkDefinitions: [check('global'), check('task-local'), check('feature-local')],
  fullFallback: { checkRefs: ['global'] } };
it.each(['task-local', 'feature-local'])('selects registered scope check outside the global fallback: %s', key => {
  const plan = buildFinalizationVerificationPlan(policy, [key]);
  expect(plan?.selectedCheckKeys).toEqual([key]);
  expect(plan?.selectedChecks.map(check => check.checkKey)).toEqual([key]);
});
it('rejects unregistered checks rather than silently falling back or expanding scope', () => {
  expect(buildFinalizationVerificationPlan(policy, ['missing'])).toBeNull();
  expect(policy.fullFallback.checkRefs).toEqual(['global']);
});
