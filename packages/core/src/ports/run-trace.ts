import type { RunObservationEvent, RunObservationSource } from './run-observation.js';
import type { TraceContext, TraceObservationIds } from './trace-observation.js';

export type RunTraceContext = NonNullable<TraceContext['otel']>;
export type RunTraceAttributes = Readonly<Record<string, string | number | boolean>>;
/** SDK-independent, best-effort projection sink. Never a business authority. */
export interface RunTraceSpan {
  context(): RunTraceContext | undefined;
  event(name: string, at: number, attributes: RunTraceAttributes): unknown;
  end(at: number, attributes: RunTraceAttributes): unknown;
}
export interface RunTraceSink {
  start(input: { name: string; at: number; attributes: RunTraceAttributes; parent?: RunTraceContext;
    link?: RunTraceContext }): RunTraceSpan;
}
/** Frozen committed Attempt result, collected alongside P09-2 observations, not a new business event. */
export interface RunTraceAttemptResult {
  readonly projectId: string; readonly featureId: string; readonly runId: string; readonly taskId: string; readonly attemptId: string;
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  readonly occurredAt: string;
  readonly source: Extract<RunObservationSource, { kind: 'state_event' }>;
}
export interface RunTraceLimits {
  readonly maxActive: number; readonly maxEnded: number; readonly maxDedup: number;
  readonly activeTtlMs: number; readonly endedTtlMs: number; readonly dedupTtlMs: number;
}
export interface RunTraceObserver {
  observe(event: RunObservationEvent): void;
  finishAttempt(result: RunTraceAttemptResult): void;
  context(identity: TraceObservationIds): RunTraceContext | undefined;
  withContext<T>(identity: TraceObservationIds, work: () => T): T;
  currentContext(): RunTraceContext | undefined;
  close(): void;
  diagnostics(): Readonly<{ active: number; ended: number; dedup: number; gaps: number; failures: number; closed: boolean }>;
}
