import type { LogContext } from './structured-log.js';

/** Operational observations only. Independent of StateEvent, RuntimeEvent, SSE and DB versions. */
export const RUN_OBSERVATION_SCHEMA_VERSION = 1 as const;
export const RUN_OBSERVATION_STATUSES = Object.freeze([
  'running', 'succeeded', 'failed', 'cancelled', 'paused', 'retrying',
  'waiting_manual', 'pending_reconciliation', 'unknown',
] as const);
export type RunObservationStatus = (typeof RUN_OBSERVATION_STATUSES)[number];
export const RUN_OBSERVATION_NEXT_ACTIONS = Object.freeze([
  'wait', 'inspect_failure', 'review_budget', 'review_configuration', 'request_resume',
  'request_retry', 'review_approval', 'reconcile', 'inspect_delivery', 'none',
] as const);
export type RunObservationNextAction = (typeof RUN_OBSERVATION_NEXT_ACTIONS)[number];
export type RunObservationStage = 'execution' | 'preflight' | 'scheduling' | 'runtime'
  | 'verification' | 'delivery' | 'closeout' | 'notification';

/** streamId is the trusted data-root namespace, never a file path. No cross-source total order. */
export type RunObservationSource =
  | { readonly kind: 'state_event'; readonly streamId: string; readonly eventId: string; readonly sequence: number }
  | { readonly kind: 'git_operation' | 'verification_batch' | 'feature_closeout'; readonly streamId: string; readonly operationId: string;
      /** Durable operation revision, comparable only within this operation. */ readonly sequence: number }
  | { readonly kind: 'notification_delivery'; readonly streamId: string; readonly operationId: string;
      /** Frozen source state event and channel identity, when the durable delivery row exposes them. */
      readonly eventId?: string; readonly channelId?: string;
      /** Persistent delivery attempt, not the Work Attempt. */
      readonly attempt: number; readonly claimGeneration?: number; readonly sequence: number }
  | { readonly kind: 'host_hook'; readonly hostInstanceId: string; readonly sequence: number };

export type RunObservationRuntimeStatus = 'completed' | 'error' | 'cancelled' | 'unknown';

export type RunObservationContext = Pick<LogContext,
  'projectId' | 'phaseId' | 'featureId' | 'taskId' | 'runId' | 'attemptId' | 'sessionId' | 'batchId' | 'errorCode' | 'durationMs'> & {
    readonly executionVersion?: number;
  };

const completed = Object.freeze(['succeeded', 'failed', 'cancelled', 'pending_reconciliation', 'waiting_manual', 'unknown'] as const);
function rule(stage: RunObservationStage, statuses: readonly RunObservationStatus[]) {
  return Object.freeze({ stage, statuses: Object.freeze(statuses) });
}
/** Completion ends only the named step; it is never an assertion about later steps. */
export const RUN_OBSERVATION_NODE_RULES = Object.freeze({
  'run.started': rule('execution', ['running']),
  'execution.preflight.completed': rule('preflight', completed),
  'task.claimed': rule('scheduling', ['succeeded']),
  'session.started': rule('runtime', ['running']),
  'session.finished': rule('runtime', completed),
  'verification.started': rule('verification', ['running']),
  'verification.finished': rule('verification', completed),
  'git.commit.completed': rule('delivery', completed),
  'git.push.completed': rule('delivery', completed),
  'feature.closeout.completed': rule('closeout', completed),
  'notification.delivered': rule('notification', ['succeeded']),
  'notification.delivery.finished': rule('notification', completed),
  'run.pause.requested': rule('execution', ['running', 'pending_reconciliation', 'unknown']),
  'run.paused': rule('execution', ['paused']),
  'run.resume.requested': rule('execution', ['pending_reconciliation', 'unknown']),
  'run.resumed': rule('execution', ['running']),
  'run.cancel.requested': rule('execution', ['running', 'pending_reconciliation', 'unknown']),
  'run.finished': rule('execution', completed),
  'execution.failed': rule('execution', ['failed']),
  'execution.retry.scheduled': rule('execution', ['retrying']),
  'execution.waiting_manual': rule('execution', ['waiting_manual']),
});
export type RunObservationNode = keyof typeof RUN_OBSERVATION_NODE_RULES;

/** Only trusted callers may assert these confirmations after consulting authoritative facts. */
export type RunObservationConfirmation = 'execution_entered' | 'delivery_confirmed';
export type RunObservationDeliveryOutcome = 'succeeded' | 'no_change' | 'failed' | 'reconcile_required';
export const RUN_OBSERVATION_CLOSEOUT_STATUSES = Object.freeze(['completed', 'blocked', 'failed', 'reconcile_required',
  'awaiting_approval', 'awaiting_resume', 'commit_failed', 'verification_required', 'budget_exhausted', 'invalidated', 'control_interrupted'] as const);
export interface RunObservationCloseoutDetails {
  readonly closeoutStatus?: (typeof RUN_OBSERVATION_CLOSEOUT_STATUSES)[number];
  readonly deliveryStatus?: 'not_requested' | 'pending' | 'succeeded' | 'failed';
}
export interface RunObservationInput extends RunObservationContext, RunObservationCloseoutDetails {
  readonly schemaVersion: typeof RUN_OBSERVATION_SCHEMA_VERSION;
  readonly node: RunObservationNode;
  /** Source occurrence time in canonical UTC ISO format, never the replay/read time. */
  readonly occurredAt: string;
  readonly source: RunObservationSource;
  /** Omission maps to unknown only for nodes that allow unknown. Never defaults to success. */
  readonly status?: RunObservationStatus;
  readonly stage?: RunObservationStage;
  readonly nextAction?: RunObservationNextAction;
  readonly confirmation?: RunObservationConfirmation;
  readonly deliveryOutcome?: RunObservationDeliveryOutcome;
  /** A verified commit SHA is safe identity; remote addresses and Git text are never included. */
  readonly commitSha?: string;
  /** Session finish facts are independent of the node status and Task/Feature acceptance. */
  readonly runtimeStatus?: RunObservationRuntimeStatus;
  readonly recordingComplete?: boolean;
  readonly stopConfirmed?: boolean;
  readonly executionVersion?: number;
  readonly eventId?: string;
  /** Verification subject; a Feature batch can carry an Attempt only as its provenance anchor. */
  readonly verificationScope?: 'task' | 'feature' | 'unknown';
  readonly verificationBatchId?: string;
  readonly gitOperationId?: string;
  readonly observationOrigin?: 'live' | 'recovered';
}
export interface RunObservationEvent extends RunObservationContext, RunObservationCloseoutDetails {
  readonly schemaVersion: typeof RUN_OBSERVATION_SCHEMA_VERSION;
  readonly eventId: string;
  readonly node: RunObservationNode;
  readonly occurredAt: string;
  readonly source: RunObservationSource;
  readonly stage: RunObservationStage;
  readonly status: RunObservationStatus;
  /** A display hint, never an argv, executable command or authorization. */
  readonly nextAction?: RunObservationNextAction;
  readonly confirmation?: RunObservationConfirmation;
  readonly deliveryOutcome?: RunObservationDeliveryOutcome;
  readonly commitSha?: string;
  readonly runtimeStatus?: RunObservationRuntimeStatus;
  readonly recordingComplete?: boolean;
  readonly stopConfirmed?: boolean;
  readonly executionVersion?: number;
  readonly verificationScope?: 'task' | 'feature' | 'unknown';
  readonly verificationBatchId?: string;
  readonly gitOperationId?: string;
  readonly observationOrigin?: 'live' | 'recovered';
}
export type RunObservationProjection = { readonly ok: true; readonly event: RunObservationEvent }
  | { readonly ok: false; readonly code: 'invalid_run_observation' | 'unsupported_run_observation_version' };
