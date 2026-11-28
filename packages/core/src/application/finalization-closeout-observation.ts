import { projectRunObservation } from './run-observation.js';
import type { RunObservationCloseoutDetails, RunObservationEvent, RunObservationNextAction, RunObservationStatus } from '../ports/run-observation.js';

/** Separate control Run and immutable historical evidence; not a business completion receipt. */
export interface FinalizationCloseoutReceipt {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly featureId: string;
  readonly runId: string;
  readonly batchId: string;
  readonly anchorRunId: string;
  readonly attemptId: string;
  readonly taskId: string;
  readonly executionVersion: number;
  readonly runRevision: number;
  readonly occurredAtUtcMs: number;
  readonly completionStatus: NonNullable<RunObservationCloseoutDetails['closeoutStatus']>;
  readonly runStatus: string;
  readonly featureStatus: string;
  readonly deliveryStatus: NonNullable<RunObservationCloseoutDetails['deliveryStatus']>;
  readonly verificationBatchId?: string;
  readonly gitOperationId?: string;
  readonly stateEvent?: { readonly id: string; readonly sequence: number };
}

export function finalizationCloseoutId(value: FinalizationCloseoutReceipt): string {
  return `finalization-closeout-observation:${value.runId}:${value.runRevision}:${value.completionStatus}`;
}

export function projectFinalizationCloseoutReceipt(value: FinalizationCloseoutReceipt, streamId: string): RunObservationEvent | undefined {
  try {
    if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.runRevision) || value.runRevision < 1
      || !Number.isSafeInteger(value.occurredAtUtcMs) || value.occurredAtUtcMs < 0
      || !Number.isSafeInteger(value.executionVersion) || value.executionVersion < 1) return undefined;
    let status: RunObservationStatus, nextAction: RunObservationNextAction;
    switch (value.completionStatus) {
      case 'completed':
        if (!value.stateEvent || !value.gitOperationId || !value.verificationBatchId
          || value.runStatus !== 'succeeded' || value.featureStatus !== 'completed' || value.deliveryStatus !== 'succeeded') return undefined;
        status = 'succeeded'; nextAction = 'none'; break;
      case 'awaiting_approval': status = 'waiting_manual'; nextAction = 'review_approval'; break;
      case 'awaiting_resume': status = 'waiting_manual'; nextAction = 'request_resume'; break;
      case 'reconcile_required': status = 'pending_reconciliation'; nextAction = 'reconcile'; break;
      case 'commit_failed': status = 'failed'; nextAction = 'request_retry'; break;
      case 'verification_required': status = 'failed'; nextAction = 'request_retry'; break;
      case 'budget_exhausted': status = 'failed'; nextAction = 'review_budget'; break;
      case 'invalidated': status = 'failed'; nextAction = 'inspect_failure'; break;
      case 'control_interrupted': status = 'pending_reconciliation'; nextAction = 'reconcile'; break;
      default: return undefined;
    }
    if (value.deliveryStatus === 'pending') { status = 'pending_reconciliation'; nextAction = 'reconcile'; }
    const event = projectRunObservation({ schemaVersion: 1, node: 'feature.closeout.completed', status, nextAction,
      occurredAt: new Date(value.occurredAtUtcMs).toISOString(),
      source: value.stateEvent ? { kind: 'state_event', streamId, eventId: value.stateEvent.id, sequence: value.stateEvent.sequence }
        : { kind: 'feature_closeout', streamId, operationId: `finalization:${value.runId}:${value.completionStatus}`, sequence: value.runRevision },
      projectId: value.projectId, featureId: value.featureId, runId: value.runId, batchId: value.batchId,
      attemptId: value.attemptId, taskId: value.taskId, executionVersion: value.executionVersion,
      closeoutStatus: value.completionStatus, deliveryStatus: value.deliveryStatus,
      ...(value.verificationBatchId ? { verificationBatchId: value.verificationBatchId } : {}),
      ...(value.gitOperationId ? { gitOperationId: value.gitOperationId } : {}) });
    return event.ok ? event.event : undefined;
  } catch { return undefined; }
}
