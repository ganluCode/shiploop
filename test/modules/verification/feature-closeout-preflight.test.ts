import { expect, it, vi } from 'vitest';
import { createFeatureCloseoutVerifier } from '../../../packages/core/src/application/feature-closeout-verifier.ts';
import { computeFeatureCheckPolicyDigest } from '../../../packages/core/src/ports/plan-approval-verification.ts';
import { FeatureCloseoutPreparationError } from '../../../packages/core/src/ports/feature-closeout.ts';

it('reports a prelaunch stop gate refusal without hiding it as an unknown verification outcome', async () => {
  const key = { projectId: 'project', featureId: 'feature', runId: 'run', inputDigest: 'a'.repeat(64) };
  const resourceIdentity = { projectId: key.projectId, attemptId: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 };
  const check = { checkKey: 'unit', scope: 'module' as const, kind: 'command' as const,
    argv: ['node', 'check.mjs'], cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] };
  const policy = { checkDefinitions: [check], fullFallback: { checkRefs: ['unit'] }, featureChecks: ['unit'] };
  const start = vi.fn(), inspect = vi.fn();
  const verifier = createFeatureCloseoutVerifier({
    prepare: async () => ({ inputDigest: key.inputDigest, checkKeys: ['unit'], input: { ...key,
      batchId: 'verification', executionVersion: 1, resourceIdentity, workspaceBaseline: {} as never,
      policy, policyDigest: computeFeatureCheckPolicyDigest(policy), environmentSummary: {}, targets: ['unit'] } }),
    verifyEvidence: vi.fn(),
    coordinator: {
      taskDag: { evaluate: () => ({ ...key, reason: 'all_passed', handoff: 'feature_final_verification' }) },
      resources: { read: () => ({ identity: resourceIdentity, invocationId: 'invocation', leases: [], processIdentity: null }) },
      stopVerifier: { verify: async () => null, inspect: vi.fn() },
      workspace: { inspect }, execute: { start }, withResource: async (_identity, run) => run(),
    },
  });
  await expect(verifier.verify(key)).rejects.toBeInstanceOf(FeatureCloseoutPreparationError);
  await expect(verifier.verify(key)).rejects.toMatchObject({ reason: 'feature_stop_unconfirmed' });
  expect(start).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
});
