import { describe, expect, it, vi } from 'vitest';
import * as adapter from '../../../../packages/core/src/ports/run-verification-poc/fact-adapter.ts';
import { computeFinalizationRetryScope, createFinalizationRetryExecutionService, evaluateFinalizationBatchContinuation } from '../../../../packages/core/src/application/finalization-retry-execution.ts';
import type { FinalizationRetryPlan } from '../../../../packages/core/src/ports/finalization-retry.ts';
import type { RunRecord } from '../../../../packages/core/src/ports/execution-store.ts';
import type { ExecutionResumeFacts } from '../../../../packages/core/src/ports/execution-resume-facts.ts';
const plan: FinalizationRetryPlan = { schemaVersion: 1, kind: 'finalization-retry-plan', projectId: 'p', featureId: 'f', historicalRunId: 'r', historicalBatchId: 'b', workKey: 'work', historicalRunStatus: 'failed', historicalRunDispatchOrdinal: 1,
  current: { featureRevision: 1, featureStatus: 'in_progress', deliveryStatus: 'failed', planDigest: 'a'.repeat(64), checkPolicyDigest: 'b'.repeat(64), headCommit: 'c'.repeat(40), codeDigest: 'd'.repeat(64), workspaceId: 'w', workspaceRevision: 1 },
  tasks: [], retainedTaskIds: ['retained'], revalidateTasks: [], finalVerification: { required: false, checkKeys: [], reasons: [], latestBatchId: 'passed-batch' },
  approval: { required: true, valid: false, approvalItemId: null, reason: 'approval_required' }, commit: { required: false, reconcileRequired: true, deliveryStatus: 'pending', operationId: 'git-op', reason: 'receipt_missing' }, missingSteps: ['approval','reconcile_commit'], coding: { taskIds: [], runtimeStarts: 0, newAttempts: 0 }, historicalRecordsMutated: false };
const run = { id: 'r', projectId: 'p', featureId: 'f', batchId: 'b', purpose: 'execute', status: 'failed', revision: 1, workKey: 'work', dispatchOrdinal: 1, inputSnapshot: { inputs: [] } } as unknown as RunRecord;
function gates() { return Object.fromEntries(['authorization','budget','occupancy','lease','evidence','git'].map(name => [name, { result: 'confirmed', reason: null, evidenceRef: 'trusted-evidence', checkedRevision: 1, validUntilUtcMs: 200 }])) as Parameters<typeof adapter.assertFinalizationRetryModel>[2]; }
function fixture(onPlan?: () => void) {
  const budget = { batch: { maxRuns: 4, maxTotalAttempts: 4, maxRuntimeStarts: 4, maxNoProgressRuns: 4, deadlineUtcMs: 10000 }, run: { maxAttemptsPerRun: 3, runTimeLimitMs: 1000 } };
  const facts = { projectId: 'p', projectStatus: 'active', targetKind: 'run', target: structuredClone(run), batch: { id: 'b', featureId: 'f', status: 'failed', revision: 1, pauseRequestedAtUtcMs: null, budgetSnapshot: budget, runsCreated: 1, attemptsCreated: 1, runtimeStarts: 1, noProgressRuns: 0, scopeSnapshot: { featureIds: ['f'], previewDigest: 'e'.repeat(64) } }, runs: [run], workspace: { workspaceId: 'w', revision: 1 }, activeAttempts: [], attemptsWithLeases: [], leases: [] } as unknown as ExecutionResumeFacts;
  let fence = 'authority-1';
  const service = createFinalizationRetryExecutionService({ planner: { prepare: async () => { onPlan?.(); return { status: 'eligible', plan: structuredClone(plan) }; } }, facts: { readFacts: () => facts, readFinalizationFence: () => fence }, nowMs: () => 100 });
  return { service, facts, drift: () => { fence = 'authority-2'; } };
}
describe('F-007 finalization-only model wiring', () => {
  it.each(['failed','succeeded','cancelled'] as const)('retains historical terminal %s and yields a new-run intent', status => {
    const historical = { ...run, status }; const scope = computeFinalizationRetryScope({ ...plan, historicalRunStatus: status });
    const before = structuredClone(historical); const decision = adapter.assertFinalizationRetryModel(historical, scope, gates(), 100);
    expect(decision.next).toEqual({ kind: 'create-finalization-run', historicalRunId: 'r', scope }); expect(decision.source).toBe(decision.target); expect(historical).toEqual(before);
  });
  it.each(['authorization','budget','occupancy','lease','evidence','git'] as const)('fails closed with unknown or expired %s', name => {
    const scope = computeFinalizationRetryScope(plan); const unknown = { ...gates(), [name]: { ...gates()[name]!, result: 'unknown' as const } };
    expect(() => adapter.assertFinalizationRetryModel(run, scope, unknown, 100)).toThrow();
    expect(() => adapter.assertFinalizationRetryModel(run, scope, { ...gates(), [name]: { ...gates()[name], validUntilUtcMs: 100 } }, 100)).toThrow();
  });
  it('rejects coding scope and historical identity drift', () => {
    const scope = computeFinalizationRetryScope(plan);
    for (const changed of [{ ...scope, historicalRunId: 'other' }, { ...scope, codingTaskIds: ['coding'] }, { ...scope, runtimeStarts: 1 }]) {
      expect(() => adapter.assertFinalizationRetryModel(run, changed as typeof scope, gates(), 100)).toThrow();
    }
    expect(() => adapter.assertFinalizationRetryModel({ ...run, status: 'running' }, scope, gates(), 100)).toThrow();
  });
  it('preserves retained evidence, missing approval and Git reconciliation in the restricted scope', () => {
    const scope = computeFinalizationRetryScope(plan); adapter.assertFinalizationRetryModel(run, scope, gates(), 100);
    expect(scope).toMatchObject({ retainedTaskIds: ['retained'], approval: { required: true, valid: false }, commit: { reconcileRequired: true }, missingSteps: ['approval','reconcile_commit'], codingTaskIds: [], runtimeStarts: 0, newAttempts: 0 });
  });
  it('calls the centralized model during real eligibility preparation', async () => {
    const spy = vi.spyOn(adapter, 'assertFinalizationRetryModel'); try { const f = fixture();
      expect((await f.service.prepareExecutionRetryFinal('p', { featureId: 'f', historicalRunId: 'r', workKey: 'work' })).kind).toBe('ready'); expect(spy).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
  });
  it('rejects evidence drift while the planner is preparing the scope', async () => {
    let drift = () => {};
    const f = fixture(() => drift());
    drift = f.drift;
    expect(await f.service.prepareExecutionRetryFinal('p', { featureId: 'f', historicalRunId: 'r', workKey: 'work' })).toMatchObject({ kind: 'rejected', reason: 'authorization_stale' });
  });
  it('rejects authority drift before any transaction mutation', async () => {
    const f = fixture(); const prepared = await f.service.prepareExecutionRetryFinal('p', { featureId: 'f', historicalRunId: 'r', workKey: 'work' }); f.drift();
    const saved: unknown[] = [];
    const transaction = new Proxy({}, { get: (_target, key) => { if (key === 'saveReceipt') return (value: unknown) => saved.push(value); throw new Error(`Unexpected mutation/read after stale authority: ${String(key)}`); } });
    const identity = { principalId: 'owner', commandId: '11111111-1111-4111-8111-111111111111', scope: { kind: 'project' as const, projectId: 'p' }, requestDigest: 'f'.repeat(64), issuedAt: new Date(100).toISOString() };
    const result = f.service.submitExecutionRetryFinal(identity, { scope: { projectId: 'p', kind: 'project' }, payload: { featureId: 'f', historicalRunId: 'r', workKey: 'work' } }, transaction as any, prepared);
    expect(result).toMatchObject({ status: 'rejected', error: { details: { reason: 'authorization_stale' } } }); expect(saved).toHaveLength(1);
  });
  it('retains parent Batch continuation rules independently of historical Run terminals', () => {
    const f = fixture(); expect(evaluateFinalizationBatchContinuation(f.facts.batch)).toMatchObject({ allowed: true, reopen: true });
    expect(evaluateFinalizationBatchContinuation({ ...f.facts.batch, status: 'succeeded' })).toMatchObject({ allowed: false });
  });
  it('rejects exhausted or unknown optional budgets before preparing an intent', async () => {
    const exhausted = fixture(); Object.assign(exhausted.facts.batch, { runsCreated: 4 });
    expect(await exhausted.service.prepareExecutionRetryFinal('p', { featureId: 'f', historicalRunId: 'r', workKey: 'work' })).toMatchObject({ kind: 'rejected', reason: 'budget_exhausted' });
    const unknown = fixture(); Object.assign(unknown.facts.batch.budgetSnapshot.batch, { maxTokenTotal: 100 });
    expect(await unknown.service.prepareExecutionRetryFinal('p', { featureId: 'f', historicalRunId: 'r', workKey: 'work' })).toMatchObject({ kind: 'rejected', reason: 'budget_exhausted' });
  });
  it('rejects a prepared value copied outside its trusted scope', async () => {
    const f = fixture(); const prepared = await f.service.prepareExecutionRetryFinal('p', { featureId: 'f', historicalRunId: 'r', workKey: 'work' });
    expect(prepared.kind).toBe('ready'); const saved: unknown[] = [];
    const transaction = new Proxy({}, { get: (_target, key) => { if (key === 'saveReceipt') return (value: unknown) => saved.push(value); throw new Error(`Unexpected access: ${String(key)}`); } });
    const receipt = f.service.submitExecutionRetryFinal({ principalId: 'owner', commandId: '22222222-2222-4222-8222-222222222222', scope: { kind: 'project', projectId: 'p' }, requestDigest: 'f'.repeat(64), issuedAt: new Date(100).toISOString() },
      { scope: { kind: 'project', projectId: 'p' }, payload: { featureId: 'f', historicalRunId: 'r', workKey: 'work' } }, transaction as any, structuredClone(prepared));
    expect(receipt).toMatchObject({ status: 'rejected', error: { details: { reason: 'authorization_stale' } } }); expect(saved).toHaveLength(1);
  });

});
