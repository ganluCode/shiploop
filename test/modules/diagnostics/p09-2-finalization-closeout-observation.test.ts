import { expect, it } from 'vitest';
import { runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';
import { projectFinalizationCloseoutReceipt, type FinalizationCloseoutReceipt } from '../../../packages/core/src/application/finalization-closeout-observation.ts';

const receipt: FinalizationCloseoutReceipt = {
  schemaVersion: 1, projectId: 'project', featureId: 'feature', runId: 'control-run', batchId: 'batch',
  anchorRunId: 'historical-run', attemptId: 'historical-attempt', taskId: 'task', executionVersion: 2,
  runRevision: 4, occurredAtUtcMs: 3000, completionStatus: 'completed', runStatus: 'succeeded',
  featureStatus: 'completed', deliveryStatus: 'succeeded', verificationBatchId: 'verification', gitOperationId: 'git',
  stateEvent: { id: 'settled-event', sequence: 7 },
};

it('[case:finalization-identity] binds the control Run separately from historical evidence and replays the same fact', () => {
  const event = projectFinalizationCloseoutReceipt(receipt, 'stream');
  expect(event).toMatchObject({ node: 'feature.closeout.completed', status: 'succeeded', nextAction: 'none',
    runId: 'control-run', attemptId: 'historical-attempt', verificationBatchId: 'verification', gitOperationId: 'git',
    source: { kind: 'state_event', eventId: 'settled-event', sequence: 7 },
    closeoutStatus: 'completed', deliveryStatus: 'succeeded' });
  expect(projectFinalizationCloseoutReceipt(receipt, 'stream')).toEqual(event);
  expect(runObservationLogFields(event!)).toMatchObject({ facts: { result: { closeoutStatus: 'completed', deliveryStatus: 'succeeded', status: 'none' } } });
  expect(projectFinalizationCloseoutReceipt({ ...receipt, stateEvent: undefined }, 'stream')).toBeUndefined();
  expect(projectFinalizationCloseoutReceipt({ ...receipt, verificationBatchId: undefined }, 'stream')).toBeUndefined();
  expect(projectFinalizationCloseoutReceipt({ ...receipt, deliveryStatus: 'pending' }, 'stream')).toBeUndefined();
});

it.each([
  ['awaiting_approval', 'waiting_manual', 'review_approval'],
  ['awaiting_resume', 'waiting_manual', 'request_resume'],
  ['reconcile_required', 'pending_reconciliation', 'reconcile'],
  ['commit_failed', 'failed', 'request_retry'],
  ['verification_required', 'failed', 'request_retry'],
  ['budget_exhausted', 'failed', 'review_budget'],
  ['invalidated', 'failed', 'inspect_failure'],
  ['control_interrupted', 'pending_reconciliation', 'reconcile'],
] as const)('[case:map-%s] maps finalization %s to a distinct result and action', (completionStatus, status, nextAction) => {
  const value: FinalizationCloseoutReceipt = { ...receipt, completionStatus, runStatus: 'paused', featureStatus: 'partial',
    deliveryStatus: completionStatus === 'reconcile_required' ? 'pending' : 'not_requested', stateEvent: undefined };
  expect(projectFinalizationCloseoutReceipt(value, 'stream')).toMatchObject({ status, nextAction, closeoutStatus: completionStatus });
});
