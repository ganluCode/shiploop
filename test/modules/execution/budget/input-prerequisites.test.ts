import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { validateConfirmedTaskVerificationPolicy } from '../../../../packages/core/src/ports/task-verification-policy.ts';
import { computeFeatureCheckPolicyDigest } from '../../../../packages/core/src/ports/plan-approval-verification.ts';
import { inspectInputPrerequisites } from '../../../../packages/core/src/adapters/fs/input-prerequisites.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';

it('accepts only explicit project-scoped input prerequisites and binds them to approval', () => {
  const policy = validateConfirmedTaskVerificationPolicy({ inputPrerequisitesByTask: { 'task-a': ['src/page.tsx'] } },
    { operation: 'test', entity: { type: 'project_settings', projectId: 'project' } });
  expect(policy.inputPrerequisitesByTask).toEqual({ 'task-a': ['src/page.tsx'] });
  const scope = { featureId: 'feature', taskIds: ['task-a'] };
  expect(computeFeatureCheckPolicyDigest({ ...policy, inputPrerequisitesByTask: {
    ...policy.inputPrerequisitesByTask, 'other-task': ['src/other.tsx'],
  }, featureChecksByFeature: { feature: [] } }, scope)).toBe(
    computeFeatureCheckPolicyDigest({ ...policy, featureChecksByFeature: { feature: [] } }, scope));
  expect(computeFeatureCheckPolicyDigest({ ...policy, featureChecksByFeature: { feature: [] } }, scope))
    .not.toBe(computeFeatureCheckPolicyDigest({ featureChecksByFeature: { feature: [] } }, scope));
  for (const path of ['../secret', '/tmp/secret', 'src//page', 'src/../page']) {
    expect(() => validateConfirmedTaskVerificationPolicy({ inputPrerequisitesByTask: { 'task-a': [path] } }, { operation: 'test' })).toThrow();
  }
  expect(() => validateConfirmedTaskVerificationPolicy(policy, { operation: 'test', entity: { type: 'global_settings' } })).toThrow();
});

it('reports missing external inputs and rejects symlinks without requiring future test outputs', async () => {
  const box = createTempSandbox('shiploop-input-prerequisites-');
  try {
    mkdirSync(join(box.path, 'src'));
    writeFileSync(join(box.path, 'src/page.tsx'), 'export const Page = 1;');
    symlinkSync(join(box.path, 'src'), join(box.path, 'linked'));
    expect(await inspectInputPrerequisites(box.path, ['src/page.tsx'])).toEqual([]);
    expect(await inspectInputPrerequisites(box.path, ['src/missing.tsx']))
      .toEqual([{ path: 'src/missing.tsx', reason: 'input_prerequisite_missing' }]);
    expect(await inspectInputPrerequisites(box.path, ['linked/page.tsx']))
      .toEqual([{ path: 'linked/page.tsx', reason: 'input_prerequisite_symlink' }]);
    expect(await inspectInputPrerequisites(box.path, [])).toEqual([]);
  } finally { box.cleanup(); }
});
