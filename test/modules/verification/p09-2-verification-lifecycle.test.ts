import { expect, it, vi } from 'vitest';
import { createNodeTaskVerificationExecutor } from '../../../packages/core/src/application/node-task-verification.ts';
import { createNodeFinalizationVerifier } from '../../../packages/core/src/application/finalization-node-verifier.ts';
import { createTaskVerificationCompletionService } from '../../../packages/core/src/application/task-verification-completion.ts';
import { createFeatureCloseoutDelivery } from '../../../packages/core/src/application/feature-closeout-delivery.ts';
import { projectVerificationReceipt, verificationReceipt } from '../../../packages/core/src/application/verification-observation.ts';
import { StorageError } from '../../../packages/core/src/ports/errors.ts';
import type { VerificationBatchRecord, VerificationStore } from '../../../packages/core/src/ports/verification-store.ts';
import type { VerificationObservationReceipt } from '../../../packages/core/src/ports/verification-observation.ts';

const control = vi.hoisted(() => ({ reason: null as string | null, stop: true, exitCode: 0, zero: false }));
vi.mock('../../../packages/core/src/application/baseline-evidence.js', async original => ({
  ...await original<typeof import('../../../packages/core/src/application/baseline-evidence.ts')>(),
  createBaselineEvidenceCollector: () => ({ collect: async ({ handle }: any) => {
    for await (const _ of handle.output) { /* drain the real protocol observer */ }
    return { stopConfirmed: control.stop, processReason: control.reason, exitCode: control.exitCode, signal: null,
      timedOut: control.reason === 'timed_out', startedAtUtcMs: 1000, endedAtUtcMs: 2000,
      output: { artifactId: 'output' }, report: { artifactId: 'report' }, integrity: { complete: true }, tail: '', tailTruncated: false };
  } }),
}));
vi.mock('../../../packages/core/src/application/code-attempt-budget.js', () => ({
  classifyStoredCodeAttempt: (_store: unknown, input: { batchId: string }) => ({
    batch: { id: input.batchId, codeDigest: 'a'.repeat(64) }, assessment: { outcome: 'passed', reason: 'passed' }, observationDigest: 'b'.repeat(64),
  }),
}));
const check = { checkKey: 'unit', scope: 'task' as const, kind: 'command' as const, argv: ['node', 'check.js'],
  cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] };
const input = { projectId: 'p', featureId: 'f', runId: 'historical', taskId: 't', attemptId: 'a', executionVersion: 1,
  batchId: 'batch', operation: 'TaskVerification.local', codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64), environmentSummary: {},
  plan: { status: 'ready' as const, selectedChecks: [check] }, targets: ['unit'] };
function fixture(options: { sinkFails?: boolean; rejectCreate?: boolean } = {}) {
  control.reason = null; control.stop = true; control.exitCode = 0; control.zero = false;
  let clock = 1000;
  let batch: VerificationBatchRecord | undefined;
  const checks: any[] = [], receipts: VerificationObservationReceipt[] = [], order: string[] = [];
  const store = {
    getVerificationBatch: () => { if (!batch) throw new StorageError('not_found', 'test', 'missing'); return batch; },
    createVerificationBatchInTransaction: (_tx: unknown, value: any) => {
      if (options.rejectCreate) throw new Error('rollback');
      if (batch) return { batch, created: false };
      batch = { ...value, id: value.batchId, revision: 1, status: 'running', endedAtUtcMs: null };
      order.push('batch_committed'); return { batch, created: true };
    },
    saveCheckResultInTransaction: (_tx: unknown, value: any) => {
      const result = { ...value, id: value.resultId }; checks.push(result); return { result, created: true };
    },
    listCheckResults: () => checks,
    finalizeVerificationBatchInTransaction: (_tx: unknown, value: any) => {
      batch = { ...batch!, status: value.status, endedAtUtcMs: value.endedAtUtcMs, revision: 2 };
      order.push('batch_finalized'); return batch;
    },
    recordObservation: (receipt: VerificationObservationReceipt) => {
      order.push(receipt.phase);
      if (options.sinkFails) throw new Error('private sink failure');
      receipts.push(receipt);
    },
  } as unknown as VerificationStore;
  const launches = vi.fn(async () => {
    order.push('process'); clock = 2000;
    return { output: { async *[Symbol.asyncIterator]() { yield { stream: 'stdout', bytes: Buffer.from('SHIPLOOP_NODE_CHECK_RESULT=' + JSON.stringify({
      schemaVersion: 1, protocol: 'shiploop.node-check', collected: true, testCount: control.zero ? 0 : 1, targets: ['unit'] }) + '\n') }; } }, cancel: async () => {} } as never;
  });
  const executorOptions = {
    verification: store, atomic: { transact: (_name: string, callback: (tx: unknown) => unknown) => callback({}) } as never,
    artifacts: {} as never, files: {} as never, processes: { start: launches },
    resolveCwd: async () => '/fixture', resolveEnvironment: () => ({}), nowUtcMs: () => clock,
  };
  const executor = createNodeTaskVerificationExecutor(executorOptions);
  return { executor, executorOptions, store, launches, receipts, order, batch: () => batch! };
}
it('records the real committed start before execution and the terminal receipt after finalization', async () => {
  const f = fixture();
  expect(await f.executor.start(input)).toMatchObject({ status: 'passed' });
  expect(f.order).toEqual(['batch_committed', 'started', 'process', 'batch_finalized', 'finished']);
  const events = f.receipts.map(receipt => projectVerificationReceipt(receipt, 'root'));
  expect(events[0]).toMatchObject({ node: 'verification.started', runId: 'historical', attemptId: 'a', verificationScope: 'task' });
  expect(events[1]).toMatchObject({ node: 'verification.finished', status: 'succeeded', durationMs: 1000, nextAction: 'wait' });
  const starts = f.launches.mock.calls.length;
  await f.executor.start(input);
  expect(f.launches).toHaveBeenCalledTimes(starts);
  expect(f.receipts).toHaveLength(2);
  expect(projectVerificationReceipt(f.receipts[0]!, 'root', true)).toBeUndefined();
  expect(projectVerificationReceipt(f.receipts[1]!, 'root', true)?.eventId).toBe(events[1]?.eventId);
});
it.each([
  ['failed', null, 1, true, 'failed', 'verification_failed'],
  ['timeout', 'timed_out', 0, true, 'failed', 'verification_timeout'],
  ['cancelled', 'cancelled', 0, true, 'cancelled', 'verification_cancelled'],
  ['uncertain', 'cancelled', 0, false, 'pending_reconciliation', 'verification_stop_unconfirmed'],
  ['zero', null, 0, true, 'pending_reconciliation', 'verification_empty'],
] as const)('maps controlled %s without inferring business acceptance', async (kind, reason, exitCode, stop, status, errorCode) => {
  const f = fixture(); control.reason = reason; control.exitCode = exitCode; control.stop = stop; control.zero = kind === 'zero';
  await f.executor.start(input);
  expect(projectVerificationReceipt(f.receipts.at(-1)!, 'root')).toMatchObject({ node: 'verification.finished', status, errorCode });
});
it.each(['cancelled', 'empty', 'unconfigured'] as const)('never fabricates started for prelaunch %s', async kind => {
  const f = fixture(); const controller = new AbortController(); if (kind === 'cancelled') controller.abort();
  await f.executor.start({ ...input, signal: controller.signal,
    plan: kind === 'empty' ? { status: 'ready', selectedChecks: [] } : kind === 'unconfigured' ? { status: 'inconclusive', selectedChecks: [check] } : input.plan });
  expect(f.launches).not.toHaveBeenCalled();
  expect(f.receipts.map(receipt => receipt.phase)).toEqual(['finished']);
  expect(f.receipts[0]).toMatchObject({ errorCode: kind === 'empty' ? 'verification_empty' : kind === 'cancelled' ? 'verification_cancelled' : 'verification_not_configured' });
});
it('rollback produces no lifecycle node, and receipt failure never changes results or retries checks', async () => {
  const rejected = fixture({ rejectCreate: true });
  await expect(rejected.executor.start(input)).rejects.toThrow('rollback');
  expect(rejected.receipts).toEqual([]); expect(rejected.launches).not.toHaveBeenCalled();
  const f = fixture({ sinkFails: true });
  expect(await f.executor.start(input)).toMatchObject({ status: 'passed' });
  expect(f.launches).toHaveBeenCalledTimes(1);
});
it('keeps the finalization control Run separate from the historical Attempt anchor', async () => {
  const f = fixture();
  await f.executor.start({ ...input, controlRunId: 'finalization', operation: 'FeatureVerification.full' });
  expect(f.batch().environmentSummary).toMatchObject({ verificationControlRunId: 'finalization' });
  expect(f.receipts[1]).toMatchObject({ anchorRunId: 'historical', context: { runId: 'finalization', attemptId: 'a' }, scope: 'feature' });
  const originalId = projectVerificationReceipt(f.receipts[1]!, 'root')?.eventId;
  const next = fixture(); await next.executor.start({ ...input, batchId: 'new-batch' });
  expect(projectVerificationReceipt(next.receipts[1]!, 'root')?.eventId).not.toBe(originalId);
});
it.each(['task', 'feature'] as const)('uses the finalization adapter with a historical %s anchor and a new control Run', async scope => {
  const f = fixture();
  const verifier = createNodeFinalizationVerifier({ ...f.executorOptions,
    attempts: { listTaskAttempts: () => [{ id: 'a', runId: 'historical', featureId: 'f', executionVersion: 1, number: 1 }] } as never,
    resolveFeatureAnchor: async () => ({ taskId: 't', attemptId: 'a', runId: 'historical', executionVersion: 1 }),
    readPolicy: () => ({ checkDefinitions: [check], fullFallback: { checkRefs: ['unit'] } }),
  });
  const request = { projectId: 'p', featureId: 'f', finalizationRunId: 'final', historicalRunId: 'historical', taskId: 't',
    planDigest: 'a'.repeat(64), checkPolicyDigest: 'b'.repeat(64), codeDigest: 'c'.repeat(64), headCommit: 'a'.repeat(40),
    workspaceBaseline: {}, checkKeys: ['unit'], deadlineUtcMs: 5000, reasons: [] };
  const result = scope === 'task' ? await verifier.revalidateTask(request) : await verifier.verifyFeature(request);
  expect(result.status).toBe('passed');
  expect(f.batch()).toMatchObject({ runId: 'historical', attemptId: 'a', environmentSummary: { verificationControlRunId: 'final' } });
  expect(f.receipts.at(-1)).toMatchObject({ anchorRunId: 'historical', scope, context: { runId: 'final', attemptId: 'a' } });
});

it('records Task manual waiting only from the lifecycle receipt and isolates sink failure', async () => {
  const f = fixture(); await f.executor.start(input);
  const identity = { projectId: 'p', attemptId: 'a', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 };
  const receipt = { disposition: 'applied', waitingFor: 'approval', stopConfirmed: true };
  const lifecycle = { recordAttemptCode: vi.fn(), submitVerification: vi.fn(() => receipt) };
  const complete = createTaskVerificationCompletionService({ attempts: { getAttempt: () => ({ ...identity, id: 'a', taskId: 't', runId: 'historical', codeRef: 'code' }) } as never,
    resources: { read: () => ({}) } as never, stopVerifier: { verify: async () => ({}) } as never,
    verification: f.store, lifecycle: lifecycle as never, publisher: {} as never, nowMs: () => 2100 });
  const result = await complete.complete({ identity, taskId: 't', runId: 'historical', verificationBatchId: 'batch', observation: {}, failures: {} });
  expect(result).toMatchObject({ outcome: 'passed', receipt: { waitingFor: 'approval' } });
  expect(f.receipts.at(-1)).toMatchObject({ phase: 'approval', status: 'waiting_manual', nextAction: 'review_approval' });
  receipt.disposition = 'replayed'; const count = f.receipts.length; await complete.complete({ identity, taskId: 't', runId: 'historical', verificationBatchId: 'batch', observation: {}, failures: {} });
  expect(f.receipts).toHaveLength(count);
});
it('keeps Feature machine success and the persisted approval gate separate without a Git commit', async () => {
  const f = fixture(); await f.executor.start({ ...input, operation: 'FeatureVerification.full' });
  const commit = vi.fn(); const finalize = vi.fn((value: any) => ({ ...value, deliveryStatus: 'not_requested' }));
  const atomic = { transact: (_name: string, callback: (tx: unknown) => unknown) => callback({
    getFeaturePlan: () => ({ feature: { revision: 1, status: 'running' } }),
    getExecutionRun: () => ({ revision: 1, status: 'running', batchId: 'parent', featureId: 'f' }),
    getExecutionBatch: () => ({ id: 'parent', revision: 1 }), listExecutionBatchMemberFeatureIds: () => ['f'], finalizeFeatureDelivery: finalize,
  }) };
  const delivery = createFeatureCloseoutDelivery({ atomic: atomic as never, verification: f.store, commit: { commit } as never,
    prepare: async () => ({ inputDigest: 'digest', codeDigest: input.codeDigest, policyDigest: input.policyDigest,
      input: { projectId: 'p', featureId: 'f', runId: 'historical', batchId: 'parent', operationId: 'git' } }),
    readApproval: async () => ({ valid: false, reason: 'manual_block' }), verifyEvidence: async () => true });
  expect(await delivery.complete({ projectId: 'p', featureId: 'f', runId: 'historical', inputDigest: 'digest' }, 'batch')).toBe('blocked');
  expect(commit).not.toHaveBeenCalled();
  expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'awaiting_approval' }));
  expect(f.receipts.at(-1)).toMatchObject({ phase: 'approval', scope: 'feature', status: 'waiting_manual', nextAction: 'review_approval' });
});
