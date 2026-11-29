import { RUN_OBSERVATION_CLOSEOUT_STATUSES } from '../ports/run-observation.js';
import { DEBUG_FACT_KEYS } from './execution-debug.js';
import { LOG_LEVELS, STRUCTURED_LOG_SCHEMA_VERSION } from '../ports/structured-log.js';
import type { LogContext, LogDropCode, LogErrorSummary, LogFacts, LogFactValue, LogFields, LogTokenMeasurement, LogTokenSummary,
  StructuredLogger, StructuredLogRecord, StructuredLogSink } from '../ports/structured-log.js';
import { USAGE_ACCOUNTING, USAGE_COVERAGE, USAGE_NORMALIZATION } from '../ports/usage-diagnostics.js';
import type { UsageDiagnosticObservation } from '../ports/usage-diagnostics.js';

const contextKeys = [
  'projectId', 'phaseId', 'batchId', 'runId', 'featureId', 'taskId', 'attemptId', 'sessionId',
  'operationId', 'commandId', 'featureCode', 'taskCode', 'provider', 'model', 'stage', 'status',
  'errorCode', 'phase', 'hostInstanceId', 'sourceRevision', 'executionVersion', 'spanId', 'parentSpanId', 'invocationId', 'requestId', 'eventId',
  'runtimeStatus', 'verificationScope', 'observationOrigin', 'verificationBatchId', 'gitOperationId',
  'observationSourceKind', 'observationStreamId', 'observationSourceEventId', 'observationSourceOperationId',
  'observationOccurredAt', 'observationConfirmation', 'observationChannelId',
] as const;
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length <= 256
  && /^[A-Za-z0-9_][A-Za-z0-9_.:/+-]*$/.test(v) && !v.includes('://') && !v.includes('..')
  && !/(?:^|[/:])(?:sk-|ghp_|github_pat_|Bearer|AKIA)/i.test(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const maxRecordBytes = 16384;
function bounded(value: object): void {
  // Only detached ASCII summaries reach serialization; never serialize input objects.
  if (JSON.stringify(value).length > maxRecordBytes) throw new Error('log_projection_failed');
}

function object(input: unknown, allowArray = false): Record<string, unknown> {
  if (!input || typeof input !== 'object' || !allowArray && Array.isArray(input)) throw new Error('log_projection_failed');
  const result: Record<string, unknown> = {};
  const keys = Reflect.ownKeys(input);
  if (keys.length > 96) throw new Error('log_projection_failed');
  for (const key of keys) {
    // V8 may expose Error.stack as a lazy accessor. It is never part of a summary.
    if (typeof key !== 'string' || key === 'message' || key === 'stack') continue;
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d || !('value' in d) || key === 'toJSON') throw new Error('log_projection_failed');
    Object.defineProperty(result, key, { value: d.value, enumerable: true });
  }
  return result;
}
function context(input: unknown): LogContext {
  const raw = object(input), result: Record<string, unknown> = {};
  for (const key of contextKeys) if (safeIdentifier(raw[key])) result[key] = raw[key];
  for (const [key, length] of [['traceId', 32], ['otelSpanId', 16]] as const) {
    const value = raw[key];
    if (typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value)) result[key] = value;
  }
  if (typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0) result.durationMs = raw.durationMs;
  return Object.freeze(result);
}

type Budget = { ancestors: Set<unknown>; nodes: number };
const budget = (): Budget => ({ ancestors: new Set(), nodes: 0 });
function safeIdentifier(value: unknown): value is string {
  if (typeof value === 'string' && value.length > 256) throw new Error('log_projection_failed');
  return identifier(value);
}
function visit<T>(input: unknown, state: Budget, depth: number, work: (raw: Record<string, unknown>) => T, array = false): T {
  if (depth > 6 || ++state.nodes > 512 || state.ancestors.has(input)) throw new Error('log_projection_failed');
  const raw = object(input, array);
  state.ancestors.add(input);
  try { return work(raw); } finally { state.ancestors.delete(input); }
}
const numericFacts = new Set(['count', 'queued', 'dropped', 'writeFailures', 'repeatCount', 'sequence',
  'retryAttempts', 'retryLimit', 'timeoutMs', 'limit', 'testCount', 'failed', 'passed', 'executionVersion',
  'observationDeliveryAttempt', 'observationClaimGeneration']);
const booleanFacts = new Set(['allowed', 'confirmed', 'stopConfirmed', 'recordingComplete', 'enabled', 'truncated']);
const nestedFacts = new Set(['result', 'results', 'checks']);
const identifierLists = new Set(['reasonCodes', 'featureIds', 'taskIds']);

function list(input: unknown[], state: Budget, depth: number, identifiers: boolean): readonly (string | LogFacts)[] {
  return visit(input, state, depth, raw => {
    if (!count(raw.length) || raw.length > 32) throw new Error('log_projection_failed');
    const result: (string | LogFacts)[] = [];
    for (let i = 0; i < raw.length; i++) {
      const item = raw[String(i)];
      if (Array.isArray(item)) throw new Error('log_projection_failed');
      if (identifiers) { if (safeIdentifier(item)) result.push(item); }
      else if (item && typeof item === 'object') result.push(facts(item, state, depth + 1));
    }
    return Object.freeze(result);
  }, true);
}
function errorSummary(input: unknown, state: Budget, depth: number): LogErrorSummary {
  return visit(input, state, depth, raw => Object.freeze({
    ...(safeIdentifier(raw.code) ? { code: raw.code } : {}),
    ...(raw.cause !== undefined && raw.cause !== null ? { cause: errorSummary(raw.cause, state, depth + 1) } : {}),
  }));
}
function facts(input: unknown, state: Budget, depth: number): LogFacts {
  return visit(input, state, depth, raw => {
    const result: Record<string, LogFactValue> = { ...context(raw) };
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'closeoutStatus' && RUN_OBSERVATION_CLOSEOUT_STATUSES.includes(value as never)) result[key] = value as string;
      else if (key === 'deliveryStatus' && typeof value === 'string' && ['not_requested', 'pending', 'succeeded', 'failed'].includes(value)) result[key] = value;
      else if (key === 'deliveryOutcome' && typeof value === 'string' && ['succeeded', 'no_change', 'failed', 'reconcile_required'].includes(value)) result[key] = value;
      else if (key === 'commitSha' && typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) result[key] = value;
      else if (numericFacts.has(key) && count(value)) result[key] = value;
      else if (booleanFacts.has(key) && typeof value === 'boolean') result[key] = value;
      else if (key === 'statusCode' && count(value) && value >= 100 && value <= 599) result[key] = value;
      else if (key === 'exitCode' && typeof value === 'number' && Number.isSafeInteger(value)) result[key] = value;
      else if (identifierLists.has(key) && Array.isArray(value)) result[key] = list(value, state, depth + 1, true);
      else if (nestedFacts.has(key) && value && typeof value === 'object') {
        result[key] = Array.isArray(value) ? list(value, state, depth + 1, false) : facts(value, state, depth + 1);
      } else if ((key === 'error' || key === 'cause') && value && typeof value === 'object') {
        result[key] = errorSummary(value, state, depth + 1);
      }
    }
    return Object.freeze(result);
  });
}
// Only ExecutionDebug enables this compatibility projection. It retains the old
// diagnostic allowlist while applying the same descriptor, size and cycle guards.
function debugSummary(input: unknown, state: Budget, depth: number): LogFacts {
  return visit(input, state, depth, raw => {
    const result: Record<string, LogFactValue> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!DEBUG_FACT_KEYS.has(key)) continue;
      if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) || safeIdentifier(value)) result[key] = value;
      else if (Array.isArray(value)) result[key] = visit(value, state, depth + 1, items => {
        if (!count(items.length) || items.length > 32) throw new Error('log_projection_failed');
        const values: LogFactValue[] = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[String(i)];
          if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item) || safeIdentifier(item)) values.push(item);
          else if (item && typeof item === 'object') values.push(debugSummary(item, state, depth + 2));
        }
        return Object.freeze(values);
      }, true);
      else if (value && typeof value === 'object') result[key] = debugSummary(value, state, depth + 1);
    }
    return Object.freeze(result);
  });
}
function member<T extends string>(input: unknown, allowed: readonly T[]): T | 'unknown' {
  if (input === undefined) return 'unknown';
  if (!allowed.includes(input as T)) throw new Error('log_projection_failed');
  return input as T;
}
const unknownMeasurement: LogTokenMeasurement = Object.freeze({ value: null, coverage: 'unknown', accounting: 'unknown', normalization: 'unknown' });
function measurement(input: unknown, state: Budget, depth: number): LogTokenMeasurement {
  if (input === undefined) return unknownMeasurement;
  return visit(input, state, depth, raw => {
    if (raw.value !== undefined && raw.value !== null && !count(raw.value)) throw new Error('log_projection_failed');
    return Object.freeze({ value: raw.value === undefined ? null : raw.value as number | null,
      coverage: member(raw.coverage, USAGE_COVERAGE), accounting: member(raw.accounting, USAGE_ACCOUNTING),
      normalization: member(raw.normalization, USAGE_NORMALIZATION) });
  });
}
function tokenSummary(raw: Record<string, unknown>, metadata: Record<string, unknown>, state: Budget, depth: number): LogTokenSummary {
  return Object.freeze({ input: measurement(raw.input, state, depth + 1), output: measurement(raw.output, state, depth + 1),
    cacheRead: measurement(raw.cacheRead, state, depth + 1), cacheWrite: measurement(raw.cacheWrite, state, depth + 1),
    reasoning: measurement(raw.reasoning, state, depth + 1), providerTotal: measurement(raw.providerTotal, state, depth + 1),
    coverage: member(metadata.coverage, USAGE_COVERAGE), accounting: member(metadata.accounting, USAGE_ACCOUNTING) });
}

/** Mirror authoritative usage-diagnostics dimensions; never compute totals or infer zero. */
export function summarizeLogTokens(usage: Pick<UsageDiagnosticObservation, 'measurements' | 'coverage' | 'accounting'>): LogTokenSummary | null {
  const state = budget();
  try {
    return visit(usage, state, 0, raw => raw.measurements === undefined ? tokenSummary({}, raw, state, 1)
      : visit(raw.measurements, state, 1, measurements => tokenSummary(measurements, raw, state, 2)));
  } catch { return null; }
}
export type LogProjection = { readonly ok: true; readonly fields: Readonly<LogContext & Pick<StructuredLogRecord, 'sequence' | 'facts' | 'error' | 'tokens'>> }
  | { readonly ok: false; readonly code: 'log_projection_failed' };

/** Unknown properties are never serialized or recursively copied. All traversed data is bounded. */
export function projectLogFields(input: unknown, debugCompatibility = false): LogProjection {
  const state = budget();
  try {
    const fields = visit(input, state, 0, raw => Object.freeze({ ...context(raw),
      ...(count(raw.sequence) ? { sequence: raw.sequence } : {}),
      ...(raw.facts !== undefined ? { facts: debugCompatibility ? debugSummary(raw.facts, state, 1) : facts(raw.facts, state, 1) } : {}),
      ...(raw.error !== undefined ? { error: debugCompatibility ? debugSummary(raw.error, state, 1) : errorSummary(raw.error, state, 1) } : {}),
      ...(raw.tokens !== undefined ? { tokens: visit(raw.tokens, state, 1, t => tokenSummary(t, t, state, 1)) } : {}),
    }));
    bounded(fields);
    return Object.freeze({ ok: true, fields });
  } catch { return Object.freeze({ ok: false, code: 'log_projection_failed' }); }
}

/** Sink implementations only receive detached, immutable summaries. */
export function createStructuredLogger(options: { sink: StructuredLogSink; clock?: () => Date;
  onDrop?: (code: LogDropCode) => void; debugCompatibility?: boolean }): StructuredLogger {
  function drop(code: LogDropCode) { try { options.onDrop?.(code); } catch { /* Auxiliary diagnostics. */ } }
  function make(bindings: LogContext, disabled = false): StructuredLogger {
    return Object.freeze({
      child(input: LogContext): StructuredLogger {
        if (disabled) return make({}, true);
        try { return make(Object.freeze({ ...bindings, ...context(input) })); }
        catch { drop('log_projection_failed'); return make({}, true); }
      },
      log(level, event, fields: LogFields = {}) {
        if (disabled) return;
        let record: StructuredLogRecord;
        try {
          if (!LOG_LEVELS.includes(level) || typeof event !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,160}$/.test(event)) throw new Error('log_projection_failed');
          const projected = projectLogFields(fields, options.debugCompatibility);
          if (!projected.ok) throw new Error(projected.code);
          record = Object.freeze({ ...bindings, ...projected.fields, schemaVersion: STRUCTURED_LOG_SCHEMA_VERSION,
            time: Date.prototype.toISOString.call(options.clock?.() ?? new Date()), level, event });
          bounded(record);
        } catch { drop('log_projection_failed'); return; }
        try {
          const pending = options.sink.write(record);
          if (pending) void Promise.resolve(pending).catch(() => drop('log_write_failed'));
        } catch { drop('log_write_failed'); }
      },
    } satisfies StructuredLogger);
  }
  return make({});
}
