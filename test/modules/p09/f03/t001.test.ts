import { expect, it } from 'vitest';
import * as core from '../../../../packages/core/src/index.ts';

import type { RunObservationInput } from '../../../../packages/core/src/ports/run-observation.ts';

function event(node: RunObservationInput['node'], extra: Partial<RunObservationInput> = {}) {
  const result = core.projectRunObservation({ schemaVersion: 1, node, occurredAt: '2026-11-27T00:00:01.000Z',
    source: { kind: 'state_event', streamId: 'root-one', eventId: 'event-one', sequence: 10 },
    projectId: 'project-one', runId: 'run-one', featureId: 'feature-one', status: 'unknown', ...extra });
  if (!result.ok) throw new Error(result.code);
  return result.event;
}

it('exports the SDK-independent observation mapping through the real Core entry', () => {
  expect(Reflect.get(core, 'projectTraceObservation')).toBeTypeOf('function');
  expect(Reflect.get(core, 'TRACE_NODE_MAPPING')).toBeDefined();
});

it('covers exactly the delivered nodes without claiming task completion or redefining statuses', () => {
  expect(Object.keys(core.TRACE_NODE_MAPPING).sort()).toEqual(Object.keys(core.RUN_OBSERVATION_NODE_RULES).sort());
  for (const [node, mapping] of Object.entries(core.TRACE_NODE_MAPPING)) expect(mapping.node).toBe(node);
  const claimed = core.projectTraceObservation(event('task.claimed', { status: 'succeeded', taskId: 'task-one', attemptId: 'attempt-one' }));
  expect(claimed).toMatchObject({ boundary: 'start', status: 'succeeded', spanName: 'shiploop.task_attempt' });
  expect(claimed.parentKey).toBe(JSON.stringify(['run', 'project-one', 'run-one']));
  const root = core.projectTraceObservation(event('run.started', { status: 'running', confirmation: 'execution_entered' }));
  expect(root.parentKey).toBeUndefined();
  expect(() => event('run.started', { status: 'running' })).toThrow();
});

it('keeps explicit attempt and feature verification ownership, source identity and watermark', () => {
  const source = { kind: 'verification_batch' as const, streamId: 'root-one', operationId: 'verify-one', sequence: 4 };
  const task = core.projectTraceObservation(event('verification.finished', { source, verificationScope: 'task', taskId: 'task-one', attemptId: 'attempt-old' }));
  expect(task.parentKey).toBe(JSON.stringify(['task_attempt', 'project-one', 'run-one', 'task-one', 'attempt-old']));
  const feature = core.projectTraceObservation(event('verification.finished', { source, verificationScope: 'feature', taskId: 'task-one', attemptId: 'attempt-old' }));
  expect(feature.parentKey).toBe(JSON.stringify(['run', 'project-one', 'run-one']));
  expect(feature.sourceWatermark).toBe(4);
  expect(feature.sourceEventId).toBe(event('verification.finished', { source }).eventId);
  expect(feature.status).toBe('unknown');
  expect(feature.unknown).toContain('missing_result');
  expect(feature.identity.business.provider).toBeUndefined();
  expect(feature.identity.business.retryCount).toBeUndefined();
});

it('does not fill missing run/attempt from current execution or invent durations', () => {
  const missing = core.projectTraceObservation(event('session.finished', { runId: undefined, sessionId: 'session-one', phaseId: 'phase-one' }));
  expect(missing.parentKey).toBeUndefined(); expect(missing.logicalKey).toBeUndefined();
  expect(missing.interval).toBeUndefined(); expect(missing.unknown).toContain('missing_start');
  expect(missing.identity.business.phaseId).toBe('phase-one');
  expect(missing.events[0].attributes.stage).toBeUndefined();
  const timed = core.projectTraceObservation(event('session.finished', { durationMs: 500 }));
  expect(timed.interval).toEqual({ start: '2026-11-27T00:00:00.500Z', end: '2026-11-27T00:00:01.000Z', reconstructed: true });
});

it('preserves replay identity and separates new attempts and deliveries', () => {
  const e = event('session.finished', { sessionId: 'session-one', taskId: 'task-one', attemptId: 'attempt-one' });
  expect(core.projectTraceObservation(e)).toEqual(core.createTraceObservationPort().observe(e));
  expect(core.projectTraceObservation(e).logicalKey).not.toBe(core.projectTraceObservation(event('session.finished', { sessionId: 'session-two', taskId: 'task-one', attemptId: 'attempt-two' })).logicalKey);
  const source = { kind: 'notification_delivery' as const, streamId: 'root-one', operationId: 'delivery-one', eventId: 'source-event', channelId: 'local-results', attempt: 1, sequence: 3 };
  const delivery = core.projectTraceObservation(event('notification.delivered', { status: 'succeeded', confirmation: 'delivery_confirmed', source }));
  expect(delivery.identity.business.deliveryId).toBe('delivery-one');
  expect(delivery.logicalKey).not.toBe(core.projectTraceObservation(event('notification.delivery.finished', { source: { ...source, attempt: 2 } })).logicalKey);
});

it('separates debug UUIDs and SDK identity, including unsampled and recovery fragments', () => {
  const debugSpanId = '12345678-1234-4123-8123-123456789abc';
  const e = event('run.resumed', { status: 'running' });
  const fragment = core.projectTraceObservation(e, { debugSpanId });
  expect(fragment.link).toBe('recovery_fragment');
  expect(core.traceLogCorrelation(fragment)).toEqual({ spanId: debugSpanId });
  const linked = core.projectTraceObservation(e, { debugSpanId, relation: 'link', otel: { traceId: '1'.repeat(32), spanId: '2'.repeat(16), sampled: false } });
  expect(linked.link).toBe('link');
  expect(core.traceLogCorrelation(linked)).toMatchObject({ traceId: '1'.repeat(32), otelSpanId: '2'.repeat(16), spanId: debugSpanId });
  expect(core.projectTraceObservation(e, { otel: { traceId: debugSpanId, spanId: debugSpanId, sampled: true } }).link).toBe('recovery_fragment');
});

it('preserves delivery and runtime qualifiers without reinterpreting their success', () => {
  const git = core.projectTraceObservation(event('git.commit.completed', { status: 'pending_reconciliation', deliveryOutcome: 'reconcile_required',
    source: { kind: 'git_operation', streamId: 'root-one', operationId: 'git-one', sequence: 2 } }));
  expect(git.facts.deliveryOutcome).toBe('reconcile_required');
  expect(git.status).toBe('pending_reconciliation');
  const session = core.projectTraceObservation(event('session.finished', { runtimeStatus: 'completed', stopConfirmed: false, recordingComplete: false }));
  expect(session.facts).toMatchObject({ runtimeStatus: 'completed', stopConfirmed: false, recordingComplete: false });
  expect(session.status).toBe('unknown');
});

it('bounds every export surface and excludes bodies, paths, URLs, credentials and arbitrary diagnostics', () => {
  const secret = 'SENSITIVE_SENTINEL';
  const input = { prompt: secret, output: secret, toolBody: secret, code: secret, path: '/tmp/private', url: 'https://secret',
    credential: secret, error: new Error(secret), description: secret, name: secret, provider: '/tmp/private', model: 'https://secret',
    projectId: 'project-one', retryCount: 2, durationMs: 0, status: 'unknown' };
  const projected = core.projectTraceExportFields(input);
  expect(projected).toEqual({ projectId: 'project-one', status: 'unknown', durationMs: 0, retryCount: 2 });
  expect(JSON.stringify(projected)).not.toContain(secret);
  expect(core.projectTraceExportFields({ 'service.name': 'shiploop', 'service.version': '1.0', environment: secret }, 'resource')).toEqual({ 'service.name': 'shiploop', 'service.version': '1.0' });
  expect(core.projectTraceExportFields({ diagnosticCode: secret, message: secret }, 'diagnostic')).toEqual({});
  expect(core.projectTraceExportFields({ diagnosticCode: 'export_failed', error: new Error(secret) }, 'diagnostic')).toEqual({ diagnosticCode: 'export_failed' });
  expect(core.projectTraceExportFields({ projectId: 'x'.repeat(129) })).toEqual({});
  expect(core.projectTraceExportFields(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`key${i}`, secret])))).toEqual({});
  let accessed = false;
  expect(core.projectTraceExportFields({ get projectId() { accessed = true; return secret; } })).toEqual({});
  expect(accessed).toBe(false);
});
