import type { FeatureCloseoutRecord } from '../ports/feature-closeout.js';
import type { RunObservationEvent } from '../ports/run-observation.js';
import { projectRunObservation } from './run-observation.js';

/** Immutable auxiliary receipt; it never authorizes delivery or changes the ledger. */
export interface CloseoutObservationReceipt {
  readonly schemaVersion: 1;
  readonly record: FeatureCloseoutRecord;
  readonly occurredAtUtcMs: number;
  readonly attemptId: string;
  readonly taskId: string;
  readonly batchId: string;
  readonly executionVersion: number;
  readonly gitOperationId?: string;
  readonly deliveryStatus?: 'not_requested' | 'pending' | 'succeeded' | 'failed';
  readonly disposition?: 'awaiting_approval' | 'delivery_failed' | 'delivery_pending';
}

export function closeoutObservationId(value: CloseoutObservationReceipt): string {
  return `feature-closeout-observation:${value.record.runId}:${value.record.revision}`;
}

export function projectCloseoutReceipt(value: CloseoutObservationReceipt, streamId: string): RunObservationEvent | undefined {
  try {
    const r = value.record;
    if (value.schemaVersion !== 1 || !r || !Number.isSafeInteger(r.revision) || r.revision < 1
      || !Number.isSafeInteger(value.occurredAtUtcMs) || value.occurredAtUtcMs < 0
      || !Number.isSafeInteger(value.executionVersion) || value.executionVersion < 1
      || !['completed', 'failed', 'blocked', 'reconcile_required'].includes(r.stage)
      || r.stage === 'completed' && (!r.evidenceRef || !value.gitOperationId)
      || !/^[a-f0-9]{64}$/.test(r.inputDigest)
      || value.disposition !== undefined && !['awaiting_approval', 'delivery_failed', 'delivery_pending'].includes(value.disposition)) return undefined;
    const outcome = r.stage === 'completed' ? { status: 'succeeded', nextAction: 'none' }
      : r.stage === 'failed' ? { status: 'failed', nextAction: 'inspect_failure' }
        : r.stage === 'reconcile_required' || value.disposition === 'delivery_pending'
          ? { status: 'pending_reconciliation', nextAction: 'reconcile' }
          : value.disposition === 'awaiting_approval' || r.reason === 'manual_hold'
            ? { status: 'waiting_manual', nextAction: 'review_approval' }
            : r.reason === 'auto_push_retry_required' || r.reason === 'feature_commit_retry_required'
              ? { status: 'failed', nextAction: 'request_retry' }
              : { status: 'failed', nextAction: 'inspect_delivery' };
    const projection = projectRunObservation({ schemaVersion: 1, node: 'feature.closeout.completed',
      source: { kind: 'feature_closeout', streamId, operationId: r.runId, sequence: r.revision },
      occurredAt: new Date(value.occurredAtUtcMs).toISOString(), projectId: r.projectId, featureId: r.featureId,
      runId: r.runId, batchId: value.batchId, taskId: value.taskId, attemptId: value.attemptId,
      executionVersion: value.executionVersion, ...outcome, closeoutStatus: r.stage,
      ...(value.deliveryStatus ? { deliveryStatus: value.deliveryStatus } : {}),
      ...(r.evidenceRef ? { verificationBatchId: r.evidenceRef } : {}),
      ...(value.gitOperationId ? { gitOperationId: value.gitOperationId } : {}),
    });
    return projection.ok ? projection.event : undefined;
  } catch { return undefined; }
}
