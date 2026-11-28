import { expect, it } from 'vitest';
import { projectCloseoutReceipt, type CloseoutObservationReceipt } from '../../../packages/core/src/application/feature-closeout-observation.ts';
import { runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';
import { projectCommittedProgressEvent } from '../../../packages/core/src/application/execution-progress-projection.ts';

it('does not treat a business finalization event as proof that the closeout ledger completed', () => {
  const event = { id: 'event-1', sequence: 1, event_type: 'feature.finalized', aggregate_type: 'feature', aggregate_id: 'feature-1', occurred_at: 3000 };
  const context = { projectId: 'project-1', featureId: 'feature-1', runId: 'run-1' };
  expect(projectCommittedProgressEvent(event, { outcome: 'completed', deliveryStatus: 'succeeded', runId: 'run-1' }, context, 'stream-1')).toBeUndefined();
  expect(projectCommittedProgressEvent({ ...event, event_type: 'feature.finalization_blocked' },
    { outcome: 'partial', deliveryStatus: 'pending', runId: 'run-1' }, context, 'stream-1')).toBeUndefined();
});

const receipt: CloseoutObservationReceipt = {
  schemaVersion: 1, occurredAtUtcMs: 3000, attemptId: 'attempt-1', taskId: 'task-1', batchId: 'batch-1', executionVersion: 2,
  gitOperationId: 'git-1', record: { projectId: 'project-1', featureId: 'feature-1', runId: 'run-1', inputDigest: 'a'.repeat(64),
    stage: 'completed', revision: 5, repairCount: 0, maxRepairs: 0, owner: 'owner', evidenceRef: 'verification-1', reason: null },
};

it('projects only durable closeout results with their exact identity and evidence', () => {
  const event = projectCloseoutReceipt(receipt, 'stream-1');
  expect(event).toMatchObject({ node: 'feature.closeout.completed', status: 'succeeded', nextAction: 'none',
    projectId: 'project-1', featureId: 'feature-1', runId: 'run-1', attemptId: 'attempt-1',
    verificationBatchId: 'verification-1', gitOperationId: 'git-1', source: { kind: 'feature_closeout', operationId: 'run-1', sequence: 5 } });
  expect(projectCloseoutReceipt(receipt, 'stream-1')).toEqual(event);
  expect(runObservationLogFields(event!)).toMatchObject({ verificationBatchId: 'verification-1', gitOperationId: 'git-1' });
  expect(projectCloseoutReceipt({ ...receipt, record: { ...receipt.record, stage: 'verified' } }, 'stream-1')).toBeUndefined();
  expect(projectCloseoutReceipt({ ...receipt, gitOperationId: undefined }, 'stream-1')).toBeUndefined();
});

it.each([
  ['failed', null, undefined, 'failed', 'inspect_failure'],
  ['blocked', 'manual_hold', undefined, 'waiting_manual', 'review_approval'],
  ['blocked', null, 'awaiting_approval', 'waiting_manual', 'review_approval'],
  ['blocked', 'auto_push_retry_required', undefined, 'failed', 'request_retry'],
  ['blocked', null, 'delivery_pending', 'pending_reconciliation', 'reconcile'],
  ['reconcile_required', null, undefined, 'pending_reconciliation', 'reconcile'],
] as const)('maps %s / %s without manufacturing success', (stage, reason, disposition, status, nextAction) => {
  expect(projectCloseoutReceipt({ ...receipt, disposition, record: { ...receipt.record, stage, reason } }, 'stream-1'))
    .toMatchObject({ status, nextAction });
});
