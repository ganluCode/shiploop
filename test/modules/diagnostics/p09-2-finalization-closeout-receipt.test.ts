import { expect, it } from 'vitest';
import { recordFinalizationCloseoutObservation, readFinalizationCloseoutReceipt } from '../../../packages/core/src/adapters/sqlite/finalization-closeout-observation.ts';
import { projectFinalizationCloseoutReceipt } from '../../../packages/core/src/application/finalization-closeout-observation.ts';
import { finalizationReceiptFixture } from '../../helpers/p09-2/finalization-receipt-fixture.ts';

it('[case:immutable-replay] reuses the exact settlement time and identity across completed replay and later Runs', () => {
  const f = finalizationReceiptFixture();
  recordFinalizationCloseoutObservation(f.session, { result: f.result, runRevision: 2, occurredAtUtcMs: 2000 }, f.anchor.id);
  recordFinalizationCloseoutObservation(f.session, { result: { ...f.result, status: 'already_completed', commit: { ...f.result.commit, operationId: null } },
    runRevision: 2, occurredAtUtcMs: 9000 }, f.anchor.id);
  expect(f.journal).toHaveLength(1);
  const receipt = readFinalizationCloseoutReceipt(f.session, f.journal[0]!);
  expect(receipt).toMatchObject({ runId: 'control-run', anchorRunId: 'historical-run', occurredAtUtcMs: 1500,
    stateEvent: { id: 'event', sequence: 9 }, verificationBatchId: 'feature-verification', gitOperationId: 'git-operation' });
  const first = projectFinalizationCloseoutReceipt(receipt, 'stream');
  // Today's run state can advance; history must retain the frozen settlement.
  f.control.revision = 4;
  f.control.status = 'failed';
  expect(projectFinalizationCloseoutReceipt(readFinalizationCloseoutReceipt(f.session, f.journal[0]!), 'stream')).toEqual(first);
});

it.each(['run', 'feature', 'batch', 'attempt', 'verification', 'git', 'event', 'digest'] as const)(
  '[case:reject-%s] rejects inconsistent source identity rather than borrowing a newer Run', kind => {
    const f = finalizationReceiptFixture();
    recordFinalizationCloseoutObservation(f.session, { result: f.result, runRevision: 2, occurredAtUtcMs: 2000 }, f.anchor.id);
    if (kind === 'run') f.tamperRow({ runId: 'latest-run' });
    if (kind === 'feature') f.tamperRow({ featureId: 'other-feature' });
    if (kind === 'batch') f.tamperRow({ batchId: 'other-batch' });
    if (kind === 'attempt') f.anchor.execution_version = 3;
    if (kind === 'verification') f.batch.status = 'failed';
    if (kind === 'git') f.git.run_id = 'latest-run';
    if (kind === 'event') f.event.payload = JSON.stringify({ runId: 'latest-run' });
    if (kind === 'digest') f.journal[0]!.request_digest = '0'.repeat(64);
    expect(() => readFinalizationCloseoutReceipt(f.session, f.journal[0]!)).toThrow();
  });

it.each(['event', 'verification', 'git'] as const)('[case:missing-%s] missing authority never yields a success receipt', kind => {
  const f = finalizationReceiptFixture();
  if (kind === 'event') f.withoutEvent();
  if (kind === 'verification') f.git.verification_refs = '[]';
  if (kind === 'git') f.git.status = 'pending';
  expect(() => recordFinalizationCloseoutObservation(f.session, { result: f.result, runRevision: 2, occurredAtUtcMs: 2000 }, f.anchor.id)).toThrow();
  expect(f.journal).toHaveLength(0);
});

it('[case:failed-replay] keeps the original settled failure when another completion call finds an inactive Run', () => {
  const f = finalizationReceiptFixture();
  f.control.status = 'failed';
  f.event.event_type = 'feature.finalization_blocked';
  f.event.payload = JSON.stringify({ runId: 'control-run', batchId: 'batch', outcome: 'partial', deliveryStatus: 'failed', operationId: 'git-operation' });
  f.git.status = 'failed';
  const result = { ...f.result, status: 'commit_failed' as const, runStatus: 'failed', featureStatus: 'partial', deliveryStatus: 'failed' };
  recordFinalizationCloseoutObservation(f.session, { result, runRevision: 2, occurredAtUtcMs: 2000 }, f.anchor.id);
  recordFinalizationCloseoutObservation(f.session, { result: { ...result, status: 'control_interrupted' }, runRevision: 2, occurredAtUtcMs: 4000 }, f.anchor.id);
  expect(f.journal).toHaveLength(1);
  expect(readFinalizationCloseoutReceipt(f.session, f.journal[0]!)).toMatchObject({ completionStatus: 'commit_failed', occurredAtUtcMs: 1500 });
});

it('[case:approval-journal] freezes an approval wait once and does not infer successful delivery from passed Tasks', () => {
  const f = finalizationReceiptFixture();
  f.control.status = 'paused';
  f.event.event_type = 'feature.finalization_blocked';
  f.event.payload = JSON.stringify({ runId: 'control-run', batchId: 'batch', outcome: 'awaiting_approval', deliveryStatus: 'not_requested', operationId: null });
  const result = { ...f.result, status: 'awaiting_approval' as const, runStatus: 'paused', featureStatus: 'awaiting_approval', deliveryStatus: 'not_requested' };
  recordFinalizationCloseoutObservation(f.session, { result, runRevision: 2, occurredAtUtcMs: 2000 }, f.anchor.id);
  expect(projectFinalizationCloseoutReceipt(readFinalizationCloseoutReceipt(f.session, f.journal[0]!), 'stream'))
    .toMatchObject({ status: 'waiting_manual', nextAction: 'review_approval', deliveryStatus: 'not_requested' });
});
