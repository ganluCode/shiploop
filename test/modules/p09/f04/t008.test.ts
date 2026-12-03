import { describe, expect, it, vi } from 'vitest';
import { createTaskVerificationCompletionService } from '../../../../packages/core/src/application/task-verification-completion.ts';
import { decideVerificationTransition } from '../../../../packages/core/src/ports/run-verification-poc/verification-machine.ts';
import type { MachineVerificationResult } from '../../../../packages/core/src/ports/verification-aggregate.ts';

const identity = {
  projectId: 'p', runId: 'r', attemptId: 'a', owner: 'owner', hostInstanceId: 'host',
  executionVersion: 1, verificationBatchId: 'v',
} as const;

const machine: MachineVerificationResult = {
  schemaVersion: 1, status: 'passed', machinePassed: true, category: 'passed', reason: 'ok',
  evidenceRefs: [], checkedCodeIdentity: { headCommit: 'h', codeDigest: 'c' },
  runtime: { result: { schemaVersion: 1, terminal: 'completed', exitCode: 0, signal: null, reason: null, durationMs: 0, usage: null, lastEventSequence: null }, stopped: { schemaVersion: 1, confirmed: true, checkedAtUtc: '2026-12-01T00:00:00.000Z', detail: null } },
  diagnostic: false, checkStatuses: { local: 'passed' },
};

function facts(overrides: Partial<Parameters<typeof decideVerificationTransition>[2]> = {}) {
  return {
    identity, currentIdentity: identity, machine, classification: 'passed' as const,
    evidence: 'current' as const, approval: 'allowed' as const, repair: 'denied' as const,
    stop: 'confirmed' as const, observationDigest: 'digest', ...overrides,
  };
}

describe('P09-4 F-008 Verification 接线', () => {
  it('从 pending 开始并在 running 完成；重复完成不会从终态倒写', () => {
    expect(decideVerificationTransition('pending', { type: 'start' }, facts())).toMatchObject({
      kind: 'allowed', source: 'pending', target: 'running',
    });
    expect(decideVerificationTransition('running', {
      type: 'finish', verificationBatchId: 'v', executionVersion: 1,
    }, facts())).toMatchObject({ kind: 'allowed', target: 'passed' });
    expect(decideVerificationTransition('passed', {
      type: 'finish', verificationBatchId: 'v', executionVersion: 1,
    }, facts())).toMatchObject({ kind: 'rejected', reason: 'event_not_allowed' });
  });

  it('人工门禁新增后保留机器 passed，但 continue 不能自动绕过审批', () => {
    expect(decideVerificationTransition('running', {
      type: 'finish', verificationBatchId: 'v', executionVersion: 1,
    }, facts({ approval: 'required' }))).toMatchObject({
      kind: 'allowed', target: 'manual_approval_required', reason: 'approval_required',
    });
    expect(decideVerificationTransition('manual_approval_required', {
      type: 'continue-passed', verificationBatchId: 'v', observationDigest: 'digest',
    }, facts({ approval: 'required' }))).toMatchObject({
      kind: 'allowed', target: 'manual_approval_required', next: { kind: 'none' },
    });
  });

  it('retry-verification 只委托现有 recoveryOnly resume，旧身份和旧结果不写回', () => {
    expect(decideVerificationTransition('passed', { type: 'retry-verification' }, facts())).toMatchObject({
      kind: 'allowed', target: 'passed',
      next: { kind: 'delegate-resume', operation: 'execution.resume', mode: 'verification-recovery' },
    });
    expect(decideVerificationTransition('passed', { type: 'retry-verification' }, facts({ stop: 'unknown' }))).toMatchObject({
      kind: 'rejected', reason: 'stop_not_confirmed',
    });
    expect(decideVerificationTransition('running', {
      type: 'finish', verificationBatchId: 'v', executionVersion: 2,
    }, facts())).toMatchObject({ kind: 'rejected', reason: 'identity_mismatch' });
  });

  it('完成服务在生命周期提交前拒绝旧 executionVersion', async () => {
    const submit = vi.fn(() => ({ disposition: 'applied', status: 'completed', waitingFor: null, stopConfirmed: true }));
    const service = createTaskVerificationCompletionService({
      attempts: { getAttempt: () => ({ projectId: 'p', id: 'a', taskId: 't', runId: 'r', owner: 'owner',
        hostInstanceId: 'host', executionVersion: 1, status: 'verifying', executionStage: 'verification',
        codeRef: 'code-ref', diagnosticRef: 'diag-ref', revision: 1 }) as never },
      resources: { read: () => ({}) as never },
      stopVerifier: { verify: async () => ({ confirmed: true }) } as never,
      verification: {
        getVerificationBatch: () => ({ id: 'v', projectId: 'p', featureId: 'f', runId: 'r', taskId: 't', attemptId: 'a',
          executionVersion: 2, revision: 1, status: 'passed', codeDigest: 'c', policyDigest: 'p', environmentSummary: {},
          checkSnapshot: [{ checkKey: 'local', scope: 'task', kind: 'command', argv: ['node'], cwdRef: null,
            environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }],
          selection: { schemaVersion: 1, mode: 'candidates', reason: 'test', selectedCheckKeys: ['local'] },
          createdAtUtcMs: 1, updatedAtUtcMs: 1, startedAtUtcMs: 1, endedAtUtcMs: 2, operation: 'test' }) as never,
        listCheckResults: () => [{ id: 'result', projectId: 'p', batchId: 'v', checkKey: 'local', argv: ['node'], cwdRef: null,
          environmentRef: null, timeoutMs: 1000, required: true, status: 'passed', exitCode: 0, signal: null,
          timedOut: false, outputArtifactId: 'out', outputDigest: 'digest', outputTail: null, startedAtUtcMs: 1, endedAtUtcMs: 2,
          createdAtUtcMs: 1, updatedAtUtcMs: 1, revision: 1 }] as never,
        readCheckResultEvidence: () => ({ status: 'complete', artifactId: 'out', contentHash: 'digest', sizeBytes: 1,
          locator: 'out', version: 1, outputTail: null }),
      } as never,
      lifecycle: { submitVerification: submit, recordAttemptCode: () => ({ codeRef: 'code-ref' }) } as never,
      publisher: { publishArtifact: vi.fn() } as never,
    });
    await expect(service.complete({ identity, taskId: 't', runId: 'r', verificationBatchId: 'v',
      observation: { runtime: { result: { schemaVersion: 1, terminal: 'completed', exitCode: 0, signal: null, reason: null, durationMs: 0, usage: null, lastEventSequence: null }, stopped: { schemaVersion: 1, confirmed: true, checkedAtUtc: '2026-12-01T00:00:00.000Z', detail: null } },
        workspaceHeld: true, beforeIdentity: { headCommit: 'h', codeDigest: 'c' }, afterIdentity: { headCommit: 'h', codeDigest: 'c' },
        testCounts: { local: 1 } }, failures: {} })).rejects.toMatchObject({ details: { reason: 'identity_mismatch' } });
    expect(submit).not.toHaveBeenCalled();
  });
});
