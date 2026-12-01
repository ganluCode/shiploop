import { expect, it } from 'vitest';
import { selectFrozenTaskChecks } from '../../../../packages/core/src/adapters/work-task-verification.ts';

it('uses the approved Feature and Task binding when selecting frozen checks', () => {
  const base = { scope: 'task', kind: 'command', argv: ['node', 'check.js'], cwdRef: null,
    environmentRef: null, timeout: 1000, required: true, requirementRefs: [] };
  const policy = { checkDefinitions: [{ ...base, checkKey: 'first' }, { ...base, checkKey: 'second' }],
    fullFallback: { checkRefs: ['first', 'second'] }, taskChecksByFeature: { feature: { task: ['second'] } } };
  expect(selectFrozenTaskChecks(policy, 'task', 'feature').map(check => check.checkKey)).toEqual(['second']);
  expect(() => selectFrozenTaskChecks(policy, 'other', 'feature')).toThrow();
});
