import { projectRunObservation } from './run-observation.js';
import { TRACE_NODE_MAPPING, TRACE_OBSERVATION_SCHEMA_VERSION } from '../ports/trace-observation.js';
import type { TraceContext, TraceObservation, TraceObservationIds, TraceObservationPort, TraceUnknownReason } from '../ports/trace-observation.js';
import type { RunObservationEvent } from '../ports/run-observation.js';

const idKeys = ['projectId', 'phaseId', 'featureId', 'taskId', 'runId', 'attemptId', 'sessionId', 'errorCode'] as const;
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/.test(v)
  && !/(sk-|ghp_|github_pat_|Bearer|AKIA)/i.test(v);
const hex = (v: unknown, n: number): v is string => typeof v === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(v) && !/^0+$/.test(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function own(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const keys = Reflect.ownKeys(input);
  if (keys.length > 64) return {};
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string') continue;
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (d && 'value' in d) result[key] = d.value;
  }
  return result;
}
/** Fixed, bounded fields for attributes, resource attributes and SDK diagnostics.
 * No arbitrary exception, description, event name or diagnostic text crosses this boundary.
 */
export function projectTraceExportFields(input: unknown, surface: 'attributes' | 'resource' | 'diagnostic' = 'attributes'): Readonly<Record<string, string | number | boolean>> {
  try {
    const raw = own(input), result: Record<string, string | number | boolean> = {};
    const allowed = surface === 'resource' ? ['service.name', 'service.version']
      : surface === 'diagnostic' ? ['diagnosticCode'] : [...idKeys, 'provider', 'model', 'status'];
    for (const key of allowed) {
      const value = raw[key];
      if (!token(value)) continue;
      if (key === 'service.name' && value !== 'shiploop') continue;
      if (key === 'diagnosticCode' && !['disabled', 'dropped', 'export_failed', 'shutdown_failed', 'invalid_configuration'].includes(value)) continue;
      result[key] = value;
    }
    if (surface === 'attributes') for (const key of ['durationMs', 'retryCount']) if (count(raw[key])) result[key] = raw[key];
    return Object.freeze(result);
  } catch { return Object.freeze({}); }
}
const date = (v: unknown): v is string => typeof v === 'string' && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function keys(e: RunObservationEvent) {
  // Missing ownership cannot be filled from an active/latest Run. Tuple encoding is collision-free.
  const key = (kind: string, ...ids: (string | number | undefined)[]) => ids.every(x => x !== undefined)
    ? JSON.stringify([kind, ...ids]) : undefined;
  const run = key('run', e.projectId, e.runId);
  const attempt = key('task_attempt', e.projectId, e.runId, e.taskId, e.attemptId);
  const s = e.source;
  const operation = s.kind !== 'state_event' && s.kind !== 'host_hook' ? s.operationId : undefined;
  const kind = TRACE_NODE_MAPPING[e.node].kind;
  const logical = kind === 'run' ? run : kind === 'task_attempt' ? attempt
    : kind === 'session' ? key(kind, e.projectId, e.runId, e.taskId, e.attemptId, e.sessionId)
      : kind === 'notification' && s.kind === 'notification_delivery' ? key(kind, s.streamId, operation, s.attempt, s.claimGeneration ?? 0)
        : key(kind, s.kind === 'host_hook' ? undefined : s.streamId, operation, kind === 'git' ? e.node : kind);
  const parent = kind === 'run' ? undefined : kind === 'session' || kind === 'verification' && e.verificationScope === 'task'
    || kind === 'git' && e.taskId !== undefined ? attempt : kind === 'verification' && e.verificationScope !== 'feature' ? undefined : run;
  return { logical, parent };
}
/** Pure projection, no SDK, cache, business mutation, polling or synthesized lifecycle. */
export function projectTraceObservation(input: RunObservationEvent, context: TraceContext = {}): TraceObservation {
  const projected = projectRunObservation(input);
  if (!projected.ok) throw new Error(projected.code);
  const e = projected.event, mapping = TRACE_NODE_MAPPING[e.node], raw = own(context);
  const otel = own(raw.otel), validContext = hex(otel.traceId, 32) && hex(otel.spanId, 16) && typeof otel.sampled === 'boolean';
  const identity = Object.freeze({ business: Object.freeze({ ...projectTraceExportFields(e),
    ...(e.source.kind !== 'host_hook' && e.source.kind !== 'state_event' ? { operationId: e.source.operationId } : {}),
    ...(e.source.kind === 'verification_batch' ? { verificationBatchId: e.source.operationId } : {}),
    ...(e.source.kind === 'git_operation' ? { gitOperationId: e.source.operationId } : {}),
    ...(e.source.kind === 'notification_delivery' ? { deliveryId: e.source.operationId,
      ...(e.source.channelId ? { channelId: e.source.channelId } : {}) } : {}),
  }) as TraceObservationIds,
    ...(token(raw.debugSpanId) ? { debugSpanId: raw.debugSpanId } : {}),
    ...(token(raw.debugParentSpanId) ? { debugParentSpanId: raw.debugParentSpanId } : {}),
    ...(validContext ? { otelTraceId: otel.traceId as string, otelSpanId: otel.spanId as string } : {}),
  });
  const unknown: TraceUnknownReason[] = [], ownership = keys(e);
  let interval: TraceObservation['interval'];
  if (mapping.boundary === 'end') {
    if (date(raw.startedAt) && raw.startedAt <= e.occurredAt) interval = { start: raw.startedAt, end: e.occurredAt, reconstructed: false };
    else if (count(e.durationMs) && Date.parse(e.occurredAt) >= e.durationMs) interval = {
      start: new Date(Date.parse(e.occurredAt) - e.durationMs).toISOString(), end: e.occurredAt, reconstructed: true };
    else unknown.push('missing_start');
  }
  if (e.durationMs === undefined) unknown.push('missing_duration');
  if (e.status === 'unknown') unknown.push('missing_result');
  if (!ownership.logical || mapping.parent !== 'root' && !ownership.parent) unknown.push('source_gap');
  const recovering = raw.recovering === true || e.node === 'run.resumed' || e.observationOrigin === 'recovered';
  if (recovering && !validContext) unknown.push('context_untrusted');
  const link = recovering && !validContext ? 'recovery_fragment' : validContext ? raw.relation === 'link' ? 'link' : 'parent' : 'none';
  const facts = Object.freeze({ stage: e.stage,
    ...(e.runtimeStatus !== undefined ? { runtimeStatus: e.runtimeStatus } : {}),
    ...(e.recordingComplete !== undefined ? { recordingComplete: e.recordingComplete } : {}),
    ...(e.stopConfirmed !== undefined ? { stopConfirmed: e.stopConfirmed } : {}),
    ...(e.deliveryOutcome !== undefined ? { deliveryOutcome: e.deliveryOutcome } : {}),
    ...(e.closeoutStatus !== undefined ? { closeoutStatus: e.closeoutStatus } : {}),
    ...(e.deliveryStatus !== undefined ? { deliveryStatus: e.deliveryStatus } : {}),
    ...(e.verificationScope !== undefined ? { verificationScope: e.verificationScope } : {}),
    ...(e.observationOrigin !== undefined ? { observationOrigin: e.observationOrigin } : {}),
  });
  return Object.freeze({ schemaVersion: TRACE_OBSERVATION_SCHEMA_VERSION, facts, node: mapping, spanName: `shiploop.${mapping.kind}`,
    parentKind: mapping.parent, boundary: mapping.boundary, identity, source: e.source,
    sourceEventId: e.eventId, sourceWatermark: e.source.sequence, status: e.status,
    ...(ownership.logical ? { logicalKey: ownership.logical } : {}), ...(ownership.parent ? { parentKey: ownership.parent } : {}),
    ...(interval ? { interval: Object.freeze(interval) } : {}), unknown: Object.freeze(unknown),
    events: Object.freeze([Object.freeze({ name: e.node, phase: 'event' as const, time: e.occurredAt,
      attributes: projectTraceExportFields(e) })]), observationOrigin: e.observationOrigin ?? 'live', link });
}
export function createTraceObservationPort(): TraceObservationPort {
  return Object.freeze({ observe: projectTraceObservation });
}
/** Legacy spanId/parentSpanId stay UUID debug fields; only SDK-generated identities use otel* names. */
export function traceLogCorrelation(observation: TraceObservation): Readonly<Record<string, string>> {
  const i = observation.identity;
  return Object.freeze({ ...(i.debugSpanId ? { spanId: i.debugSpanId } : {}),
    ...(i.debugParentSpanId ? { parentSpanId: i.debugParentSpanId } : {}),
    ...(i.otelTraceId ? { traceId: i.otelTraceId } : {}), ...(i.otelSpanId ? { otelSpanId: i.otelSpanId } : {}) });
}
