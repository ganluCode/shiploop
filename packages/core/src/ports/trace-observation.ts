import type { RunObservationEvent, RunObservationNode, RunObservationSource } from './run-observation.js';

export const TRACE_OBSERVATION_SCHEMA_VERSION = 1 as const;
export const TRACE_NODE_KINDS = Object.freeze(['run', 'task_attempt', 'session', 'verification', 'git', 'closeout', 'notification'] as const);
export type TraceNodeKind = (typeof TRACE_NODE_KINDS)[number];
export type TraceNodeBoundary = 'start' | 'end' | 'point';
export type TraceUnknownReason = 'missing_start' | 'missing_duration' | 'missing_result' | 'source_gap' | 'context_untrusted';

export interface TraceNodeMapping {
  readonly node: RunObservationNode;
  readonly kind: TraceNodeKind;
  readonly parent: TraceNodeKind | 'root' | 'explicit_context';
  readonly boundary: TraceNodeBoundary;
  /** Primary collector ownership; event.source remains authoritative (post-commit hooks may cite durable events). */
  readonly source: 'state_event' | 'verification_batch' | 'git_operation' | 'feature_closeout' | 'notification_delivery' | 'host_hook';
  readonly retry: 'business_attempt' | 'delivery_attempt' | 'none' | 'unknown';
}

export const TRACE_NODE_MAPPING: Readonly<Record<RunObservationNode, TraceNodeMapping>> = Object.freeze({
  'run.started': { node: 'run.started', kind: 'run', parent: 'root', boundary: 'start', source: 'host_hook', retry: 'none' },
  'run.finished': { node: 'run.finished', kind: 'run', parent: 'root', boundary: 'end', source: 'state_event', retry: 'none' },
  'run.pause.requested': { node: 'run.pause.requested', kind: 'run', parent: 'root', boundary: 'point', source: 'state_event', retry: 'none' },
  'run.paused': { node: 'run.paused', kind: 'run', parent: 'root', boundary: 'point', source: 'host_hook', retry: 'none' },
  'run.resume.requested': { node: 'run.resume.requested', kind: 'run', parent: 'root', boundary: 'point', source: 'state_event', retry: 'none' },
  'run.resumed': { node: 'run.resumed', kind: 'run', parent: 'root', boundary: 'point', source: 'host_hook', retry: 'none' },
  'run.cancel.requested': { node: 'run.cancel.requested', kind: 'run', parent: 'root', boundary: 'point', source: 'state_event', retry: 'none' },
  'task.claimed': { node: 'task.claimed', kind: 'task_attempt', parent: 'run', boundary: 'start', source: 'state_event', retry: 'business_attempt' },
  'execution.preflight.completed': { node: 'execution.preflight.completed', kind: 'run', parent: 'run', boundary: 'point', source: 'host_hook', retry: 'none' },
  'session.started': { node: 'session.started', kind: 'session', parent: 'task_attempt', boundary: 'start', source: 'state_event', retry: 'unknown' },
  'session.finished': { node: 'session.finished', kind: 'session', parent: 'task_attempt', boundary: 'end', source: 'state_event', retry: 'unknown' },
  'verification.started': { node: 'verification.started', kind: 'verification', parent: 'explicit_context', boundary: 'start', source: 'verification_batch', retry: 'unknown' },
  'verification.finished': { node: 'verification.finished', kind: 'verification', parent: 'explicit_context', boundary: 'end', source: 'verification_batch', retry: 'unknown' },
  'git.commit.completed': { node: 'git.commit.completed', kind: 'git', parent: 'explicit_context', boundary: 'end', source: 'git_operation', retry: 'unknown' },
  'git.push.completed': { node: 'git.push.completed', kind: 'git', parent: 'explicit_context', boundary: 'end', source: 'git_operation', retry: 'unknown' },
  'feature.closeout.completed': { node: 'feature.closeout.completed', kind: 'closeout', parent: 'run', boundary: 'end', source: 'feature_closeout', retry: 'unknown' },
  'notification.delivered': { node: 'notification.delivered', kind: 'notification', parent: 'run', boundary: 'end', source: 'notification_delivery', retry: 'delivery_attempt' },
  'notification.delivery.finished': { node: 'notification.delivery.finished', kind: 'notification', parent: 'run', boundary: 'end', source: 'notification_delivery', retry: 'delivery_attempt' },
  'execution.failed': { node: 'execution.failed', kind: 'run', parent: 'run', boundary: 'point', source: 'state_event', retry: 'none' },
  'execution.retry.scheduled': { node: 'execution.retry.scheduled', kind: 'task_attempt', parent: 'run', boundary: 'point', source: 'state_event', retry: 'business_attempt' },
  'execution.waiting_manual': { node: 'execution.waiting_manual', kind: 'run', parent: 'run', boundary: 'point', source: 'state_event', retry: 'none' },
});
Object.values(TRACE_NODE_MAPPING).forEach(Object.freeze);

export interface TraceObservationIds {
  readonly projectId?: string; readonly phaseId?: string; readonly featureId?: string; readonly taskId?: string;
  readonly runId?: string; readonly attemptId?: string; readonly sessionId?: string;
  readonly operationId?: string; readonly verificationBatchId?: string; readonly gitOperationId?: string;
  readonly deliveryId?: string; readonly channelId?: string;
  readonly provider?: string; readonly model?: string; readonly status?: string; readonly errorCode?: string;
  readonly durationMs?: number; readonly retryCount?: number;
}
export interface TraceObservationIdentity {
  readonly business: TraceObservationIds;
  readonly debugSpanId?: string; readonly debugParentSpanId?: string;
  readonly otelTraceId?: string; readonly otelSpanId?: string; readonly otelParentSpanId?: string;
}
export interface TraceObservationEvent {
  readonly name: string; readonly phase: 'start' | 'end' | 'event'; readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly time?: string; readonly description?: string;
}
export interface TraceObservation {
  readonly schemaVersion: typeof TRACE_OBSERVATION_SCHEMA_VERSION;
  readonly node: TraceNodeMapping; readonly spanName: string; readonly parentKind: TraceNodeMapping['parent'];
  readonly boundary: TraceNodeBoundary; readonly identity: TraceObservationIdentity;
  readonly source: RunObservationSource; readonly sourceEventId: string; readonly sourceWatermark?: number;
  readonly facts: Readonly<Pick<RunObservationEvent, 'stage' | 'runtimeStatus' | 'recordingComplete' | 'stopConfirmed' | 'deliveryOutcome' | 'closeoutStatus' | 'deliveryStatus' | 'verificationScope' | 'observationOrigin'>>;
  readonly interval?: { readonly start: string; readonly end: string; readonly reconstructed: boolean };
  readonly logicalKey?: string; readonly parentKey?: string;
  readonly status: string; readonly unknown: readonly TraceUnknownReason[];
  readonly events: readonly TraceObservationEvent[];
  readonly observationOrigin: 'live' | 'recovered';
  readonly link: 'parent' | 'link' | 'recovery_fragment' | 'none';
}
export interface TraceContext {
  /** Only supplied by trusted assembly after matching the complete frozen business identity. */
  readonly otel?: { readonly traceId: string; readonly spanId: string; readonly sampled: boolean };
  readonly relation?: 'parent' | 'link';
  readonly recovering?: boolean;
  readonly debugSpanId?: string; readonly debugParentSpanId?: string;
  readonly startedAt?: string;
}
export interface TraceObservationPort {
  observe(event: RunObservationEvent, context?: TraceContext): TraceObservation;
}
