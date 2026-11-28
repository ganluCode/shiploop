import { expect, it, vi } from 'vitest';
import { finalizationObservationFixture, type ObservedFinalization } from '../../../helpers/p09-2/finalization-observation-fixture.ts';
import { finalizationReceiptFixture } from '../../../helpers/p09-2/finalization-receipt-fixture.ts';
import { recordFinalizationCloseoutObservation, readFinalizationCloseoutReceipt } from '../../../../packages/core/src/adapters/sqlite/finalization-closeout-observation.ts';
import { projectFinalizationCloseoutReceipt } from '../../../../packages/core/src/application/finalization-closeout-observation.ts';

it('[case:completion-to-node] wires the actual completion result through the journal to the control Run node', async () => {
  const journal = finalizationReceiptFixture();
  const f = finalizationObservationFixture(value => recordFinalizationCloseoutObservation(journal.session, value, journal.anchor.id));
  expect(await f.execute()).toMatchObject({ status: 'completed' });
  expect(journal.journal).toHaveLength(1);
  const first = projectFinalizationCloseoutReceipt(readFinalizationCloseoutReceipt(journal.session, journal.journal[0]!), 'stream');
  expect(first).toMatchObject({ status: 'succeeded', runId: 'control-run', attemptId: 'historical-attempt',
    verificationBatchId: 'feature-verification', gitOperationId: 'git-operation' });
  await f.execute();
  expect(journal.journal).toHaveLength(1);
  expect(projectFinalizationCloseoutReceipt(readFinalizationCloseoutReceipt(journal.session, journal.journal[0]!), 'stream')).toEqual(first);
  expect(f.delivery.commit).toHaveBeenCalledTimes(1);
});

it('[case:journal-failure] journal failures after a successful commit never change completion or cause a second write', async () => {
  const journal = finalizationReceiptFixture();
  journal.withoutEvent();
  const f = finalizationObservationFixture(value => recordFinalizationCloseoutObservation(journal.session, value, journal.anchor.id));
  expect(await f.execute()).toMatchObject({ status: 'completed' });
  await f.execute();
  expect(journal.journal).toHaveLength(0);
  expect(f.delivery.commit).toHaveBeenCalledTimes(1);
  expect(f.run.status).toBe('succeeded');
});

it('[case:success-replay] observes the persisted control Run result, never starts coding or repeats a completed commit', async () => {
  const observed = vi.fn();
  const f = finalizationObservationFixture(observed);
  expect(await f.execute()).toMatchObject({ status: 'completed', runId: 'control-run', runtimeStarts: 0, newAttempts: 0 });
  expect(observed).toHaveBeenLastCalledWith(expect.objectContaining({ runRevision: 2,
    result: expect.objectContaining({ status: 'completed', runStatus: 'succeeded', featureStatus: 'completed' }) }));
  expect(await f.execute()).toMatchObject({ status: 'already_completed' });
  expect(f.delivery.commit).toHaveBeenCalledTimes(1);
  expect(f.planner.prepare).toHaveBeenCalledTimes(1);
  expect(f.settle).toHaveBeenCalledTimes(1);
});

it('[case:approval-wait] observes a durable human wait and never commits or clears the hold', async () => {
  const observed = vi.fn();
  const f = finalizationObservationFixture(observed);
  f.setPlan({ approval: { required: true, valid: false, approvalItemId: 'hold', reason: 'manual_hold' } });
  expect(await f.execute()).toMatchObject({ status: 'awaiting_approval', runStatus: 'paused' });
  expect(await f.execute()).toMatchObject({ status: 'awaiting_approval', runStatus: 'paused' });
  expect(f.feature.status).toBe('awaiting_approval');
  expect(f.delivery.commit).not.toHaveBeenCalled();
  expect(observed).toHaveBeenCalledTimes(2);
});

it.each(['failed', 'unknown'] as const)('[case:commit-%s] preserves delivery failure or uncertainty without another commit', async status => {
  const observed = vi.fn();
  const f = finalizationObservationFixture(observed);
  f.delivery.commit.mockResolvedValue({ ...f.operation, status, deliveryStatus: status === 'failed' ? 'failed' : 'pending', reasonCode: 'commit_failed' });
  expect(await f.execute()).toMatchObject({ status: status === 'failed' ? 'commit_failed' : 'reconcile_required' });
  await f.execute();
  expect(f.delivery.commit).toHaveBeenCalledTimes(1);
  expect(observed.mock.calls[0]![0]).toMatchObject({ result: { deliveryStatus: status === 'failed' ? 'failed' : 'pending' } });
});

it('[case:pending-only-reconcile] an existing pending operation is reconciled without another commit', async () => {
  const observed = vi.fn();
  const f = finalizationObservationFixture(observed);
  f.delivery.readOperation.mockReturnValue({ ...f.operation, status: 'pending', deliveryStatus: 'pending' });
  expect(await f.execute()).toMatchObject({ status: 'reconcile_required' });
  expect(f.delivery.reconcile).toHaveBeenCalledTimes(1);
  expect(f.delivery.commit).not.toHaveBeenCalled();
  expect(observed).toHaveBeenCalledWith(expect.objectContaining({ result: expect.objectContaining({ status: 'reconcile_required' }) }));
});

it('[case:paused-only-resume] a paused finalization Run only requests resume and never begins another operation', async () => {
  const observed = vi.fn();
  const f = finalizationObservationFixture(observed);
  f.setRun({ status: 'paused' });
  expect(await f.execute()).toMatchObject({ status: 'awaiting_resume' });
  expect(f.planner.prepare).not.toHaveBeenCalled();
  expect(f.delivery.commit).not.toHaveBeenCalled();
});

it('[case:no-check-replay] missing verification does not cause a check, commit, Attempt or Runtime start', async () => {
  const observed = vi.fn();
  const f = finalizationObservationFixture(observed);
  f.setPlan({ finalVerification: { required: true, checkKeys: ['check'], reasons: ['verification_missing'], latestBatchId: null } });
  expect(await f.execute()).toMatchObject({ status: 'verification_required', runtimeStarts: 0, newAttempts: 0 });
  expect(f.delivery.commit).not.toHaveBeenCalled();
  expect(f.settle).not.toHaveBeenCalled();
});

it.each(['throw', 'reject', 'pending', 'mutate'] as const)('[case:observer-%s] observer failures do not change settlement or retention decisions', async mode => {
  const f = finalizationObservationFixture((value: ObservedFinalization) => {
    if (mode === 'throw') throw Error('observer unavailable');
    if (mode === 'reject') return Promise.reject(Error('observer unavailable'));
    if (mode === 'pending') return new Promise<void>(() => {});
    (value.result as { status: string }).status = 'commit_failed';
  });
  expect(await f.execute()).toMatchObject({ status: 'completed', runStatus: 'succeeded' });
  expect(f.run.status).toBe('succeeded');
  expect(f.delivery.commit).toHaveBeenCalledTimes(1);
});
