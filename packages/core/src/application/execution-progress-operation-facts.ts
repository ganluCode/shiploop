import { projectRunObservation } from './run-observation.js';
import { progressStatus } from './execution-progress-projection.js';
import type { RunObservationContext, RunObservationEvent } from '../ports/run-observation.js';

export interface ProgressVerificationFact {
  id: string; revision: number; status: string; started_at: number | null; ended_at: number | null;
}
export interface ProgressNotificationFact {
  delivery_id: string; attempt: number; outcome: string; occurred_at: number; receipt: string | null;
}
/** started_at is immutable and belongs to initial revision 1; the terminal revision is durable. */
export function projectVerificationProgress(fact: ProgressVerificationFact, context: RunObservationContext, streamId: string): readonly RunObservationEvent[] {
  const events: RunObservationEvent[] = [];
  try {
    if (fact.started_at !== null) {
      const started = projectRunObservation({ ...context, schemaVersion: 1, node: 'verification.started', status: 'running',
        occurredAt: new Date(fact.started_at).toISOString(), source: { kind: 'verification_batch', streamId, operationId: fact.id, sequence: 1 } });
      if (started.ok) events.push(started.event);
    }
    if (fact.status !== 'running' && fact.ended_at !== null && Number.isSafeInteger(fact.revision) && fact.revision >= 2) {
      const finished = projectRunObservation({ ...context, schemaVersion: 1, node: 'verification.finished', status: progressStatus(fact.status),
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
    const succeeded = fact.outcome === 'succeeded' && fact.receipt !== null;
    const result = projectRunObservation({ ...context, schemaVersion: 1,
      node: succeeded ? 'notification.delivered' : 'notification.delivery.finished',
      status: succeeded ? 'succeeded' : fact.outcome === 'failed' ? 'failed' : 'unknown',
      occurredAt: new Date(fact.occurred_at).toISOString(),
      source: { kind: 'notification_delivery', streamId, operationId: fact.delivery_id, attempt: fact.attempt, sequence: fact.attempt },
      ...(succeeded ? { confirmation: 'delivery_confirmed' } : {}),
    });
    return result.ok ? result.event : undefined;
  } catch { return undefined; }
}
