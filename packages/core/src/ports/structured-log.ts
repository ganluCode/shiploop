/** Operational summaries only: never a business event, audit log or usage authority. */
import type { DebugScope } from './execution-debug.js';
import type { UsageAccounting, UsageCoverage, UsageMeasurement } from './usage-diagnostics.js';

/** Additive extension of the existing diagnostic JSON schema, independent of DB/events. */
export const STRUCTURED_LOG_SCHEMA_VERSION = 1;
export const LOG_LEVELS = Object.freeze(['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const);
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogContext extends DebugScope {
  readonly provider?: string; readonly model?: string;
  readonly stage?: string; readonly status?: string; readonly errorCode?: string;
  readonly durationMs?: number;
  /** Diagnostic phase (start/end/error/decision), not the requirement's phaseId or execution stage. */
  readonly phase?: string;
  readonly hostInstanceId?: string; readonly sourceRevision?: string;
  readonly spanId?: string; readonly parentSpanId?: string;
  readonly traceId?: string; readonly otelSpanId?: string;
  readonly invocationId?: string; readonly requestId?: string; readonly eventId?: string;
  readonly verificationBatchId?: string; readonly gitOperationId?: string;
}

/** No derived total. Dimensions can overlap and must never be added together. */
export type LogTokenMeasurement = Readonly<Pick<UsageMeasurement, 'value' | 'coverage' | 'accounting' | 'normalization'>>;
export interface LogTokenSummary {
  readonly input: LogTokenMeasurement; readonly output: LogTokenMeasurement;
  readonly cacheRead: LogTokenMeasurement; readonly cacheWrite: LogTokenMeasurement;
  readonly reasoning: LogTokenMeasurement; readonly providerTotal: LogTokenMeasurement;
  readonly coverage: UsageCoverage; readonly accounting: UsageAccounting;
}
export type LogFactValue = string | number | boolean | null | LogFacts | LogErrorSummary | readonly LogFactValue[];
export interface LogFacts { readonly [key: string]: LogFactValue }
export interface LogErrorSummary { readonly code?: string; readonly cause?: LogErrorSummary }

/** Input is untrusted at runtime. Unknown keys are dropped; known fields are validated. */
export interface LogFields extends LogContext {
  readonly sequence?: number;
  readonly facts?: unknown; readonly error?: unknown; readonly tokens?: LogTokenSummary;
}
export interface StructuredLogRecord extends LogContext {
  readonly schemaVersion: typeof STRUCTURED_LOG_SCHEMA_VERSION;
  readonly time: string; readonly level: LogLevel; readonly event: string;
  readonly sequence?: number;
  readonly facts?: LogFacts; readonly error?: LogErrorSummary; readonly tokens?: LogTokenSummary;
}
export interface StructuredLogSink {
  /** Synchronous enqueue or contained asynchronous write; failures never control Work. */
  write(record: StructuredLogRecord): void | Promise<void>;
}
export type LogDropCode = 'log_projection_failed' | 'log_write_failed';

/**
 * Bindings are copied/frozen at child creation. Precedence is parent < child < record.
 * Invalid fields are omitted (and do not erase an inherited valid value). Unsafe
 * object traversal drops the whole record; an unsafe child stays disabled.
 */
export interface StructuredLogger {
  child(bindings: LogContext): StructuredLogger;
  log(level: LogLevel, event: string, fields?: LogFields): void;
}
