import { projectRunObservation } from './run-observation.js';
import type { VerificationBatchRecord } from '../ports/verification-store.js';
import type { VerificationObservationReceipt } from '../ports/verification-observation.js';
import type { RunObservationEvent } from '../ports/run-observation.js';

export function verificationScope(operation: string): VerificationObservationReceipt['scope'] {
  if (operation === 'FeatureVerification.full') return 'feature';
  return ['TaskVerification.local', 'TaskVerification.recovery', 'TaskVerification.settledRecovery',
    'FinalizationVerification.task', 'TaskPush.revalidate'].includes(operation) ? 'task' : 'unknown';
}

/** Fixed vocabulary only: no command output, exception text, cwd or environment enters the receipt. */
export function verificationFinishOutcome(status: string, reason: string | null): Pick<VerificationObservationReceipt, 'status' | 'errorCode' | 'nextAction'> {
  if (reason === 'stop_unconfirmed') return { status: 'pending_reconciliation', errorCode: 'verification_stop_unconfirmed', nextAction: 'reconcile' };
  if (reason === 'cancelled') return { status: 'cancelled', errorCode: 'verification_cancelled', nextAction: 'request_resume' };
  if (['timed_out', 'run_deadline_reached', 'batch_deadline_reached'].includes(reason ?? '')) return { status: 'failed', errorCode: 'verification_timeout', nextAction: 'inspect_failure' };
  if (reason === 'empty_check_set') return { status: 'pending_reconciliation', errorCode: 'verification_empty', nextAction: 'review_configuration' };
  if (reason === 'plan_not_ready') return { status: 'pending_reconciliation', errorCode: 'verification_not_configured', nextAction: 'review_configuration' };
  if (status === 'passed') return { status: 'succeeded', nextAction: 'wait' };
  if (status === 'failed' || status === 'error') return { status: 'failed', errorCode: status === 'failed' ? 'verification_failed' : 'verification_error', nextAction: 'inspect_failure' };
  return { status: 'pending_reconciliation', errorCode: 'verification_inconclusive', nextAction: 'reconcile' };
}

export function verificationReceipt(batch: VerificationBatchRecord, phase: 'started' | 'finished', controlRunId = batch.runId,
  reason: string | null = null): VerificationObservationReceipt {
  return { schemaVersion: 1, batchId: batch.id, batchRevision: batch.revision, anchorRunId: batch.runId,
    context: { projectId: batch.projectId, featureId: batch.featureId, runId: controlRunId, taskId: batch.taskId,
      attemptId: batch.attemptId, executionVersion: batch.executionVersion },
    phase, occurredAtUtcMs: (phase === 'started' ? batch.startedAtUtcMs : batch.endedAtUtcMs)!,
    startedAtUtcMs: batch.startedAtUtcMs, scope: verificationScope(batch.operation),
    ...(phase === 'started' ? { status: 'running' as const, nextAction: 'wait' as const } : verificationFinishOutcome(batch.status, reason)) };
}

/** Recovery changes provenance, never the logical identity or original occurrence time. */
export function projectVerificationReceipt(receipt: VerificationObservationReceipt, streamId: string, historical = false): RunObservationEvent | undefined {
  try {
    if (receipt.schemaVersion !== 1 || historical && receipt.phase === 'started'
      || !['started', 'finished', 'approval'].includes(receipt.phase)
      || !Number.isSafeInteger(receipt.batchRevision) || receipt.batchRevision < 1
      || !Number.isSafeInteger(receipt.occurredAtUtcMs) || receipt.occurredAtUtcMs < 0) return undefined;
    const event = projectRunObservation({ ...receipt.context, schemaVersion: 1,
      node: receipt.phase === 'started' ? 'verification.started' : 'verification.finished', status: receipt.status,
      occurredAt: new Date(receipt.occurredAtUtcMs).toISOString(),
      source: { kind: 'verification_batch', streamId, operationId: receipt.batchId,
        sequence: receipt.phase === 'approval' ? receipt.batchRevision + 1 : receipt.phase === 'started' ? 1 : receipt.batchRevision },
      verificationScope: receipt.scope, observationOrigin: historical ? 'recovered' : 'live',
      ...(receipt.errorCode ? { errorCode: receipt.errorCode } : {}), ...(receipt.nextAction ? { nextAction: receipt.nextAction } : {}),
      ...(receipt.phase === 'finished' && receipt.startedAtUtcMs !== null && receipt.occurredAtUtcMs >= receipt.startedAtUtcMs
        ? { durationMs: receipt.occurredAtUtcMs - receipt.startedAtUtcMs } : {}) });
    return event.ok ? event.event : undefined;
  } catch { return undefined; }
}
