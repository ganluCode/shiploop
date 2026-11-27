import { expect, it } from 'vitest';
import { validateGitOperationDetailResultWire } from '../../../packages/host/src/client/app-wire.ts';

const digest = 'a'.repeat(64), sha = 'b'.repeat(40);
function response() {
  return { operation: {
    operationId: 'integration-1', projectId: 'project-1', featureId: 'feature-1', runId: 'run-1',
    attemptId: null, executionVersion: 1, operationType: 'integration', intentDigest: digest,
    repositoryBindingId: 'binding-1', repoIdentity: 'repo-1', expectedHead: sha, candidateTree: sha,
    codeDigest: digest, actualCommit: null, actualTree: null, actualParent: null,
    verificationRefs: [], approvalRefs: [], message: 'integration',
    gitIdentity: { name: 'Test', email: 'test@example.com', confirmed: true }, deliveryPolicyDigest: digest,
    runtimeSource: null, status: 'pending', exitCode: null, durationMs: null, reasonCode: null,
    deliveryStatus: null, receipt: null, settledAt: null, revision: 1,
    createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z',
    integration: { integrationId: 'integration-1', targetBase: sha, inputDigest: digest,
      approvedInputs: [], mergeOrder: [], verificationScope: [], predecessors: [], recoveryState: 'none', workspacePreserved: false,
      result: { commitSha: null, treeSha: null, inputDigest: digest, integrationId: 'integration-1', targetBaseline: sha,
        verificationEvidence: { evidenceId: 'evidence-1', evidenceDigest: digest,
          planRef: { id: 'plan-1', digest }, resultRef: { id: 'result-1', digest } } } },
  } };
}

it('accepts integration result provenance and verification artifact references emitted by Core', () => {
  const value = response();
  expect(validateGitOperationDetailResultWire(value)).toEqual(value);
});

it('still rejects malformed provenance, references and unknown extensions', () => {
  for (const mutate of [
    (r: any) => { r.targetBaseline = 'invalid'; },
    (r: any) => { r.integrationId = '../invalid'; },
    (r: any) => { r.verificationEvidence.planRef.digest = 'invalid'; },
    (r: any) => { r.verificationEvidence.resultRef.extra = true; },
    (r: any) => { r.unexpected = true; },
  ]) {
    const value = response(); mutate(value.operation.integration.result);
    expect(() => validateGitOperationDetailResultWire(value)).toThrowError(expect.objectContaining({code: 'response_malformed'}));
  }
});
