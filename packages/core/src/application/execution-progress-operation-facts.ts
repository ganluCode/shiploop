import { projectRunObservation } from './run-observation.js';
import { verificationFinishOutcome } from './verification-observation.js';
import type { RunObservationContext, RunObservationEvent } from '../ports/run-observation.js';

export interface ProgressVerificationFact {
  id: string; revision: number; status: string; started_at: number | null; ended_at: number | null;
  operation?: string; execution_version?: number; timed_out?: boolean;
  check_count?: number; timed_out_count?: number;
  reason_code?: string | null; approval_waiting?: boolean;
}
export interface ProgressNotificationFact {
  result_id?: string; result_sequence?: number; delivery_id: string; attempt: number; outcome: string;
  occurred_at: number; receipt: string | null; failure_reason?: string | null; delivery_status?: string;
  event_id?: string; channel_id?: string; claim_generation?: number;
}
function verificationOutcome(fact: ProgressVerificationFact): Pick<import('../ports/verification-observation.js').VerificationObservationReceipt, 'status' | 'errorCode' | 'nextAction'> {
  if (fact.approval_waiting && fact.status === 'passed') return { status: 'waiting_manual', nextAction: 'review_approval' };
  const reason = fact.timed_out || (fact.timed_out_count ?? 0) > 0 ? 'timed_out'
    : fact.check_count === 0 ? 'empty_check_set' : fact.reason_code ?? null;
  return verificationFinishOutcome(fact.status, reason);
}

/** started_at is immutable and belongs to initial revision 1; the terminal revision is durable. */
export function projectVerificationProgress(fact: ProgressVerificationFact, context: RunObservationContext, streamId: string,
  options: { historical?: boolean } = {}): readonly RunObservationEvent[] {
  const events: RunObservationEvent[] = [];
  const verificationScope = fact.operation === 'FeatureVerification.full' ? 'feature' as const
    : fact.operation === 'TaskVerification.local' || fact.operation === 'TaskVerification.recovery'
      || fact.operation === 'TaskVerification.settledRecovery' || fact.operation === 'FinalizationVerification.task'
      || fact.operation === 'TaskPush.revalidate' ? 'task' as const : 'unknown' as const;
  const origin = options.historical ? 'recovered' as const : 'live' as const;
  const details = { verificationScope, observationOrigin: origin,
    ...(Number.isSafeInteger(fact.execution_version) && fact.execution_version! > 0 ? { executionVersion: fact.execution_version } : {}) };
  try {
    if (!options.historical && fact.started_at !== null) {
      const started = projectRunObservation({ ...context, ...details, schemaVersion: 1, node: 'verification.started', status: 'running',
        occurredAt: new Date(fact.started_at).toISOString(), source: { kind: 'verification_batch', streamId, operationId: fact.id, sequence: 1 } });
      if (started.ok) events.push(started.event);
    }
    if (fact.status !== 'running' && fact.ended_at !== null && Number.isSafeInteger(fact.revision) && fact.revision >= 2) {
      const outcome = verificationOutcome(fact);
      const finished = projectRunObservation({ ...context, ...details, schemaVersion: 1, node: 'verification.finished', status: outcome.status,
        ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
        ...(outcome.nextAction === undefined ? {} : { nextAction: outcome.nextAction }),
        occurredAt: new Date(fact.ended_at).toISOString(), source: { kind: 'verification_batch', streamId, operationId: fact.id, sequence: fact.revision },
        ...(fact.started_at !== null && fact.ended_at >= fact.started_at ? { durationMs: fact.ended_at - fact.started_at } : {}),
      });
      if (finished.ok) events.push(finished.event);
    }
  } catch { /* Missing or invalid times never become read-time facts. */ }
  return Object.freeze(events);
}

/** Only a persisted successful attempt with a receipt proves delivery, never an outbox status. */
export function projectNotificationProgress(fact: ProgressNotificationFact, context: RunObservationContext, streamId: string): RunObservationEvent | undefined {
  try {
    if (!['succeeded', 'failed'].includes(fact.outcome)) return undefined;
    const succeeded = fact.outcome === 'succeeded' && fact.receipt !== null
      && (fact.delivery_status === undefined || fact.delivery_status === 'delivered');
    const nextAction = succeeded ? undefined
      : fact.outcome === 'failed' && fact.delivery_status === 'retry_scheduled' ? 'request_retry' as const
        : 'inspect_delivery' as const;
    const errorCode = fact.outcome === 'failed'
      ? ({ send_timeout: 'send_timeout', send_timeout_stop_unconfirmed: 'send_timeout_stop_unconfirmed',
          receipt_persistence_failed: 'receipt_persistence_failed' } as const)[fact.failure_reason ?? ''] ?? 'notification_delivery_failed'
      : undefined;
    const source = {
      kind: 'notification_delivery' as const, streamId, operationId: fact.delivery_id,
      ...(fact.event_id === undefined ? {} : { eventId: fact.event_id }),
      ...(fact.channel_id === undefined ? {} : { channelId: fact.channel_id }),
      attempt: fact.attempt,
      ...(fact.claim_generation === undefined ? {} : { claimGeneration: fact.claim_generation }),
      sequence: fact.result_sequence ?? fact.attempt,
    };
    const result = projectRunObservation({ ...context, schemaVersion: 1,
      node: succeeded ? 'notification.delivered' : 'notification.delivery.finished',
      status: succeeded ? 'succeeded' : fact.outcome === 'failed' ? 'failed' : 'unknown',
      occurredAt: new Date(fact.occurred_at).toISOString(), source,
      ...(succeeded ? { confirmation: 'delivery_confirmed' as const } : {}),
      ...(nextAction === undefined ? {} : { nextAction }),
      ...(errorCode === undefined ? {} : { errorCode }),
    });
    return result.ok ? result.event : undefined;
  } catch { return undefined; }
}
