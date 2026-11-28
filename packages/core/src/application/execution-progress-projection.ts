import { projectRunObservation } from './run-observation.js';
import type { RunObservationContext, RunObservationEvent, RunObservationNode, RunObservationRuntimeStatus, RunObservationSource,
  RunObservationStatus } from '../ports/run-observation.js';

export interface CommittedProgressEvent {
  id: string; sequence: number; aggregate_revision?: number; event_type: string; aggregate_type: string;
  aggregate_id: string; occurred_at: number;
}
export interface ProgressGitFact { id: string; revision: number; operation_type: string; status?: string; actual_commit?: string | null; duration_ms?: number | null; reason_code?: string | null }

/** One owner per logical node: hooks must not duplicate nodes owned by these durable sources. */
export const PROGRESS_NODE_SOURCES = Object.freeze({
  'task.claimed': 'state_event', 'session.started': 'state_event', 'session.finished': 'state_event',
  'run.pause.requested': 'state_event', 'run.resume.requested': 'state_event', 'run.cancel.requested': 'state_event',
  'run.finished': 'state_event', 'execution.waiting_manual': 'state_event', 'execution.failed': 'state_event',
  'execution.retry.scheduled': 'state_event', 'feature.closeout.completed': 'closeout_receipt',
  'verification.started': 'verification_batch', 'verification.finished': 'verification_batch',
  'git.commit.completed': 'git_operation', 'git.push.completed': 'git_operation', 'notification.delivered': 'notification_delivery',
  'notification.delivery.finished': 'notification_delivery',
  // These lack a sufficient committed source today. Later Tasks add post-commit hooks.
  // Hook ownership is a collection responsibility, not an observation source kind.
  'run.started': 'post_commit_hook', 'execution.preflight.completed': 'post_commit_hook',
  'run.paused': 'post_commit_hook', 'run.resumed': 'post_commit_hook',
} as const);

export function progressStatus(value: unknown): RunObservationStatus {
  switch (value) {
    case 'succeeded': case 'passed': case 'no_change': return 'succeeded';
    case 'failed': case 'error': return 'failed';
    case 'cancelled': return 'cancelled';
    case 'inconclusive': case 'unknown': return 'pending_reconciliation';
    default: return 'unknown';
  }
}

/** Frozen event payloads determine history; current rows provide immutable identity only. */
export function projectCommittedProgressEvent(event: CommittedProgressEvent, payload: Readonly<Record<string, unknown>>,
  context: RunObservationContext, streamId: string, git?: ProgressGitFact): RunObservationEvent | undefined {
  let node: RunObservationNode | undefined, status: RunObservationStatus = progressStatus(payload.status);
  let runtimeStatus: RunObservationRuntimeStatus | undefined;
  let recordingComplete: boolean | undefined;
  let stopConfirmed: boolean | undefined;
  let nextAction: import('../ports/run-observation.js').RunObservationNextAction | undefined;
  let source: RunObservationSource = { kind: 'state_event', streamId, eventId: event.id, sequence: event.sequence };
  switch (event.event_type) {
    case 'task.claimed': node = 'task.claimed'; status = 'succeeded'; break;
    case 'work.session.updated':
      if (payload.status === 'started') { node = 'session.started'; status = 'running'; }
      else if (payload.status === 'ended' || payload.status === 'stopped') {
        node = 'session.finished';
        if (payload.runtimeStatus === 'completed' || payload.runtimeStatus === 'error' || payload.runtimeStatus === 'cancelled' || payload.runtimeStatus === 'unknown') {
          runtimeStatus = payload.runtimeStatus;
          status = payload.runtimeStatus === 'completed' ? 'succeeded' : payload.runtimeStatus === 'cancelled' ? 'cancelled'
            : payload.runtimeStatus === 'error' ? 'failed' : 'unknown';
        } else status = 'unknown';
        if (typeof payload.recordingComplete === 'boolean') recordingComplete = payload.recordingComplete;
        if (typeof payload.stopConfirmed === 'boolean') stopConfirmed = payload.stopConfirmed;
      }
      break;
    // Existing pause/resume events include command admission. They do not prove
    // process stop or re-entry into execution, even if today's Run has advanced.
    case 'execution.run.paused': node = 'run.pause.requested'; status = 'pending_reconciliation'; nextAction = 'wait'; break;
    case 'execution.run.resumed': node = 'run.resume.requested'; status = 'pending_reconciliation'; nextAction = 'wait'; break;
    case 'execution.run.cancelling': node = 'run.cancel.requested'; status = 'pending_reconciliation'; nextAction = 'wait'; break;
    case 'execution.run.cancelled': node = 'run.finished'; status = 'cancelled'; nextAction = 'none'; break;
    case 'execution.run.ended': node = 'run.finished'; nextAction = status === 'succeeded' ? 'none' : status === 'failed' ? 'inspect_failure' : 'reconcile'; break;
    case 'task.action_required': node = 'execution.waiting_manual'; status = 'waiting_manual'; nextAction = 'review_approval'; break;
    // Business finalization precedes the durable closeout transition and cannot
    // establish its result. Closeout observations require their own receipt.
    case 'feature.finalized':
    case 'feature.finalization_blocked': return undefined;
    case 'task.attempt.updated':
      if (payload.status === 'failed') { node = 'execution.failed'; status = 'failed'; }
      else if (payload.status === 'retrying') { node = 'execution.retry.scheduled'; status = 'retrying'; }
      break;
    case 'git.operation.registered':
      if (!git || git.id !== event.aggregate_id || !['task_commit', 'feature_final_commit', 'integration_commit'].includes(git.operation_type)) return undefined;
      node = 'git.commit.completed'; status = 'pending_reconciliation'; nextAction = 'reconcile';
      source = { kind: 'git_operation', streamId, operationId: git.id, sequence: 1 };
      break;
    case 'git.operation.settled':
      if (!git || git.id !== event.aggregate_id || !['task_commit', 'feature_final_commit', 'integration_commit'].includes(git.operation_type)
        || !Number.isSafeInteger(event.aggregate_revision) || event.aggregate_revision! < 2) return undefined;
      node = 'git.commit.completed';
      source = { kind: 'git_operation', streamId, operationId: git.id, sequence: event.aggregate_revision! };
      if (payload.status === 'no_change' || payload.status === 'succeeded') status = 'succeeded';
      else if (payload.status === 'failed') status = 'failed';
      else status = 'pending_reconciliation';
      nextAction = status === 'failed' ? 'inspect_delivery' : status === 'pending_reconciliation' ? 'reconcile' : 'none';
      break;
  }
  if (!node) return undefined;
  try {
    const executionVersion = typeof payload.executionVersion === 'number' && Number.isSafeInteger(payload.executionVersion) && payload.executionVersion >= 1
      ? payload.executionVersion : undefined;
    const durationMs = typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs) && payload.durationMs >= 0 ? payload.durationMs
      : node.startsWith('git.') && git !== undefined && git.revision === event.aggregate_revision && git.status === payload.status
        && typeof git.duration_ms === 'number' && Number.isFinite(git.duration_ms) && git.duration_ms >= 0 ? git.duration_ms : undefined;
    const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : context.errorCode;
    const deliveryOutcome = node.startsWith('git.')
      ? payload.status === 'succeeded' ? 'succeeded' as const
        : payload.status === 'no_change' ? 'no_change' as const
          : payload.status === 'failed' ? 'failed' as const : 'reconcile_required' as const : undefined;
    const commitSha = node.startsWith('git.') && git !== undefined && git.revision === event.aggregate_revision
      && (git.status === undefined || git.status === payload.status)
      && typeof git.actual_commit === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(git.actual_commit)
      ? git.actual_commit : undefined;
    const observation = projectRunObservation({ ...context, schemaVersion: 1, node, status,
      ...(executionVersion === undefined ? {} : { executionVersion }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(deliveryOutcome === undefined ? {} : { deliveryOutcome }),
      ...(commitSha === undefined ? {} : { commitSha }),
      ...(runtimeStatus === undefined ? {} : { runtimeStatus }),
      ...(recordingComplete === undefined ? {} : { recordingComplete }),
      ...(stopConfirmed === undefined ? {} : { stopConfirmed }),
      occurredAt: new Date(event.occurred_at).toISOString(), source, ...(nextAction ? { nextAction } : {}) });
    return observation.ok ? observation.event : undefined;
  } catch { return undefined; }
}
