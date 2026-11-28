/** Operational diagnostics only; never execution authority or evidence. */
import type { RunObservationEvent } from './run-observation.js';
export interface RunObservationSummary {
  readonly kind: 'diagnostic_interpretation';
  readonly runId: string;
  readonly state: 'running' | 'completed' | 'paused' | 'failed' | 'waiting_human' | 'unknown';
  readonly source: 'business_snapshot' | 'unknown';
  readonly completeness: 'partial';
  readonly gaps: readonly string[];
  readonly lastSucceeded: readonly RunObservationEvent['node'][];
  readonly active: readonly RunObservationEvent['node'][];
  readonly nextActions: readonly string[];
  readonly nodes: readonly RunObservationEvent[];
  readonly branches: readonly {
    readonly taskId: string; readonly status: string; readonly attemptId?: string;
    readonly dependsOn: readonly string[];
    readonly lastSucceeded: readonly RunObservationEvent['node'][];
    readonly active: readonly RunObservationEvent['node'][];
  }[];
}
import type { NotificationHealth } from './notification-health.js';
import type { LogContext, LogLevel, LogTokenSummary } from './structured-log.js';
export interface DebugScope {
  readonly projectId?: string; readonly phaseId?: string; readonly batchId?: string; readonly runId?: string;
  readonly featureId?: string; readonly taskId?: string; readonly attemptId?: string;
  readonly sessionId?: string; readonly operationId?: string; readonly commandId?: string;
  readonly featureCode?: string; readonly taskCode?: string;
  readonly provider?: string; readonly model?: string; readonly stage?: string; readonly status?: string;
  readonly errorCode?: string; readonly invocationId?: string; readonly requestId?: string; readonly eventId?: string;
}
export interface DebugConfiguration { readonly enabled: boolean; readonly projectId?: string }
/** Version-one records remain valid; structured summary fields are optional extensions. */
export interface DebugRecord extends LogContext {
  readonly level?: LogLevel; readonly tokens?: LogTokenSummary;
  readonly schemaVersion: 1; readonly time: string; readonly event: string;
  readonly phase: string; readonly hostInstanceId: string; readonly sourceRevision: string;
  readonly sequence: number; readonly spanId?: string; readonly parentSpanId?: string;
  readonly durationMs?: number; readonly facts?: Readonly<Record<string, unknown>>;
  readonly error?: Readonly<Record<string, unknown>>;
}
export interface DebugReadRequest {
  readonly batchId?: string; readonly runId?: string; readonly taskId?: string; readonly after?: number; readonly limit?: number;
  readonly observationAfter?: string;
}
export interface DebugPage {
  readonly records: readonly DebugRecord[]; readonly cursor: number;
  readonly truncated: boolean; readonly oldestSequence: number | null;
  /** Optional Run diagnostic projection; separate from the legacy debug cursor. */
  readonly observation?: RunObservationSummary & {
    readonly observationCursor: string | null; readonly observationTruncated: boolean;
  };
}
export interface DebugStatus extends DebugConfiguration {
  readonly notifications?: NotificationHealth;
  readonly queued: number; readonly dropped: number; readonly writeFailures: number;
  readonly lastError: string | null; readonly maxFileBytes: number; readonly maxFiles: number;
  readonly maxTotalBytes: number; readonly retentionDays: number;
  readonly active: readonly (DebugScope & { event: string; spanId: string; elapsedMs: number })[];
}
export interface DebugSink {
  enabled(scope: DebugScope): boolean;
  emit(scope: DebugScope, record: Omit<DebugRecord, keyof DebugScope | 'schemaVersion' | 'time' | 'sequence' | 'hostInstanceId' | 'sourceRevision'>): void;
}
export interface ExecutionDebug {
  run<T>(scope: DebugScope, work: () => T): T;
  instrument<T extends object>(stage: string, service: T): T;
  configure(value: DebugConfiguration): Promise<DebugStatus>;
  status(): DebugStatus;
  read(request: DebugReadRequest): Promise<DebugPage>;
  flush(): Promise<void>;
  close(): Promise<void>;
}
