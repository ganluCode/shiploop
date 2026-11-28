import type { FinalizationCompletionDeps } from '../../../packages/core/src/application/finalization-completion.ts';
import { createFinalizationCompletionService } from '../../../packages/core/src/application/finalization-completion.ts';
import type { FinalizationCompletionResult, FinalizationGitOperationView } from '../../../packages/core/src/ports/finalization-completion.ts';
import type { FinalizationRetryPlan } from '../../../packages/core/src/ports/finalization-retry.ts';
import type { RunRecord, ExecutionBatchRecord } from '../../../packages/core/src/ports/execution-store.ts';
import type { FeatureRecord } from '../../../packages/core/src/ports/plan-store.ts';
import { vi } from 'vitest';

/** In-memory business ports only: no Git, SQLite, Runtime, processes or sleeps. */
export function finalizationObservationFixture(onResult?: FinalizationCompletionDeps['onResult']) {
  const now = 1000;
  const current = { featureRevision: 1, featureStatus: 'partial', deliveryStatus: 'failed' as const,
    planDigest: 'a'.repeat(64), checkPolicyDigest: 'b'.repeat(64), headCommit: 'c'.repeat(40), codeDigest: 'd'.repeat(64),
    workspaceId: 'workspace', workspaceRevision: 1 };
  const scope = { schemaVersion: 1, kind: 'finalization-only', historicalRunId: 'historical-run', historicalBatchId: 'batch',
    retryPlanDigest: 'e'.repeat(64), ...current, retainedTaskIds: ['task'], codingTaskIds: [], runtimeStarts: 0, newAttempts: 0,
    commit: { required: true, reconcileRequired: false, operationId: null, deliveryStatus: 'failed' } };
  let run = { id: 'control-run', projectId: 'project', featureId: 'feature', batchId: 'batch', revision: 1,
    purpose: 'execute', status: 'running', workKey: 'work', inputSnapshot: { finalization: scope },
    pauseRequestedAtUtcMs: null, startedAtUtcMs: now, runTimeLimitMs: 60000, maxAttemptsPerRun: 2,
    attemptsCreated: 0 } as unknown as RunRecord;
  let batch = { id: 'batch', projectId: 'project', featureId: 'feature', revision: 1, status: 'running',
    scopeSnapshot: { executionFeatureIds: ['feature'] }, pauseRequestedAtUtcMs: null, deadlineAtUtcMs: 61000, runsCreated: 2, attemptsCreated: 1, runtimeStarts: 1, noProgressRuns: 0,
    budgetSnapshot: { batch: { maxRuns: 3, maxTotalAttempts: 5, maxRuntimeStarts: 5, maxNoProgressRuns: 3, deadlineUtcMs: 61000 } } } as unknown as ExecutionBatchRecord;
  let feature = { id: 'feature', projectId: 'project', revision: 1, status: 'running', deliveryStatus: 'failed' } as unknown as FeatureRecord;
  let plan: FinalizationRetryPlan = { schemaVersion: 1, kind: 'finalization-retry-plan', projectId: 'project', featureId: 'feature',
    historicalRunId: 'historical-run', historicalBatchId: 'batch', workKey: 'work', historicalRunStatus: 'failed', historicalRunDispatchOrdinal: 1,
    current, tasks: [{ taskId: 'task', taskStatus: 'passed', evidence: 'valid', retainedCheckKeys: ['check'], checks: [], reasons: [],
      latestAttemptId: 'historical-attempt', latestVerificationBatchId: 'task-verification' }], retainedTaskIds: ['task'], revalidateTasks: [],
    finalVerification: { required: false, checkKeys: ['feature-check'], reasons: [], latestBatchId: 'feature-verification' },
    approval: { required: true, valid: true, approvalItemId: 'approval', reason: null },
    commit: { required: true, reconcileRequired: false, deliveryStatus: 'failed', operationId: null, reason: null },
    missingSteps: ['commit', 'finalize'], coding: { taskIds: [], runtimeStarts: 0, newAttempts: 0 }, historicalRecordsMutated: false };
  const operation: FinalizationGitOperationView = { operationId: 'git-operation', status: 'succeeded',
    expectedHead: current.headCommit, candidateTree: 'f'.repeat(40), actualCommit: 'f'.repeat(40), actualTree: 'f'.repeat(40),
    deliveryStatus: 'succeeded', reasonCode: null };
  const settle = vi.fn((input: { outcome: string; deliveryStatus: string; reason: string }) => {
    run = { ...run, status: input.outcome === 'completed' ? 'succeeded' : input.outcome === 'awaiting_approval' ? 'paused' : 'failed',
      revision: run.revision + 1, reason: input.reason } as RunRecord;
    feature = { ...feature, status: input.outcome, deliveryStatus: input.deliveryStatus, revision: feature.revision + 1 } as FeatureRecord;
    batch = { ...batch, status: run.status, revision: batch.revision + 1 } as ExecutionBatchRecord;
    return { run, feature, batch, outcome: input.outcome, deliveryStatus: input.deliveryStatus };
  });
  const delivery = { readOperation: vi.fn((): FinalizationGitOperationView | null => null),
    commit: vi.fn(async () => operation), verifyOperation: vi.fn(async () => ({ matched: true, reasonCode: null })),
    reconcile: vi.fn(async () => ({ outcome: 'not_executed' as const, reasonCode: null, operation: {} as never })) };
  const planner = { prepare: vi.fn(async () => ({ status: 'eligible' as const, plan })) };
  const deps: FinalizationCompletionDeps = {
    facts: { readFacts: () => ({ projectId: 'project', projectStatus: 'active', targetKind: 'run', target: run, batch,
      runs: [run], activeAttempts: [], attemptsWithLeases: [], leases: [], workspace: { workspaceId: 'workspace', featureId: 'feature',
      status: 'retained', revision: 1, runId: 'historical-run', attemptId: 'historical-attempt', headCommit: current.headCommit,
      codeDigest: current.codeDigest, repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: 'repository', canonicalPath: '/fixture',
      gitCommonDir: '/fixture/.git', branch: 'feature', baseCommit: current.headCommit } }) },
    planner, delivery,
    atomic: { transact: (_name, callback) => callback({ getFeaturePlan: () => ({ feature }), getExecutionRun: () => run,
      getExecutionBatch: () => batch, finalizeFeatureDelivery: settle } as never) },
    attempts: { getAttempt: vi.fn(() => ({ id: 'historical-attempt', runId: 'historical-run', executionVersion: 2,
      owner: 'owner', hostInstanceId: 'host' })) } as unknown as FinalizationCompletionDeps['attempts'],
    readDeliveryConfig: () => ({ message: 'delivery', gitIdentity: { name: 'Test', email: 'test@example.test', confirmed: true }, deliveryPolicyDigest: '1'.repeat(64) }),
    nowMs: () => now, newOperationId: () => 'git-operation', onResult,
  };
  return { deps, delivery, planner, settle, operation, get run() { return run; }, get feature() { return feature; },
    setPlan(update: Partial<FinalizationRetryPlan>) { plan = { ...plan, ...update }; },
    setRun(update: Partial<RunRecord>) { run = { ...run, ...update }; },
    service: createFinalizationCompletionService(deps), execute: () => createFinalizationCompletionService(deps).execute({ projectId: 'project', runId: 'control-run' }),
  };
}

export type ObservedFinalization = { result: FinalizationCompletionResult; runRevision: number; occurredAtUtcMs: number };
