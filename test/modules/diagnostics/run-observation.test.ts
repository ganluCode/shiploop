import { expect, it } from 'vitest';
import { compareRunObservationSources, projectRunObservation, runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';
import { RUN_OBSERVATION_NODE_RULES, RUN_OBSERVATION_SCHEMA_VERSION } from '../../../packages/core/src/ports/run-observation.ts';
import type { RunObservationEvent, RunObservationNode, RunObservationSource } from '../../../packages/core/src/ports/run-observation.ts';
import { createStructuredLogger, projectLogFields } from '../../../packages/core/src/application/structured-log.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';
import { PUBLIC_STATE_EVENT_TYPES, PUBLIC_EVENT_SCHEMA_VERSION } from '../../../packages/core/src/ports/events.ts';

const time = '2026-11-27T12:00:00.000Z';
const hook: RunObservationSource = { kind: 'host_hook', hostInstanceId: 'host-one', sequence: 1 };
const state: RunObservationSource = { kind: 'state_event', streamId: 'root-one', eventId: 'event-one', sequence: 12 };
const verification: RunObservationSource = { kind: 'verification_batch', streamId: 'root-one', operationId: 'verification-one', sequence: 2 };
const git: RunObservationSource = { kind: 'git_operation', streamId: 'root-one', operationId: 'git-one', sequence: 2 };
const notification: RunObservationSource = { kind: 'notification_delivery', streamId: 'root-one', operationId: 'delivery-one', attempt: 1, sequence: 2 };
function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: 1, node: 'session.finished', occurredAt: time, source: hook, status: 'succeeded', ...overrides };
}
function event(overrides: Record<string, unknown> = {}): RunObservationEvent {
  const projected = projectRunObservation(input(overrides));
  expect(projected.ok).toBe(true);
  if (!projected.ok) throw new Error(projected.code);
  return projected.event;
}
function invalid(overrides: Record<string, unknown>) {
  expect(projectRunObservation(input(overrides))).toEqual({ ok: false, code: 'invalid_run_observation' });
}

it('[case:preflight] keeps unknown identities and duration absent and completion distinct from success', () => {
  const result = projectRunObservation({ schemaVersion: 1, node: 'execution.preflight.completed',
    occurredAt: '2026-11-27T12:00:00.000Z', status: 'failed', errorCode: 'budget_exhausted',
    source: { kind: 'host_hook', hostInstanceId: 'host-one', sequence: 1 }, nextAction: 'review_budget' });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.event).toMatchObject({ schemaVersion: 1, stage: 'preflight', status: 'failed', nextAction: 'review_budget' });
  for (const field of ['runId', 'attemptId', 'sessionId', 'durationMs']) expect(result.event).not.toHaveProperty(field);
});

it('[case:nodes] defines required lifecycle nodes and constrains step status without implying downstream success', () => {
  const required: RunObservationNode[] = ['run.started', 'execution.preflight.completed', 'task.claimed', 'session.started',
    'session.finished', 'verification.started', 'verification.finished', 'git.commit.completed', 'git.push.completed',
    'feature.closeout.completed', 'notification.delivered'];
  for (const node of required) expect(RUN_OBSERVATION_NODE_RULES).toHaveProperty(node);
  for (const [node, rule] of Object.entries(RUN_OBSERVATION_NODE_RULES)) {
    const source = node.startsWith('git.') ? git : node.startsWith('verification.') ? verification
      : node.startsWith('notification.') ? notification : hook;
    for (const status of rule.statuses) {
      const observed = event({ node, source, status, runId: 'run-one',
        ...(node === 'run.started' ? { confirmation: 'execution_entered' } : {}),
        ...(node === 'notification.delivered' ? { confirmation: 'delivery_confirmed' } : {}) });
      expect(observed.stage).toBe(rule.stage);
      expect(observed.status).toBe(status);
      expect(observed).not.toHaveProperty('taskPassed');
      expect(observed).not.toHaveProperty('gitDelivered');
    }
  }
  for (const node of ['session.finished', 'verification.finished', 'git.commit.completed', 'git.push.completed', 'feature.closeout.completed']) {
    const source = node.startsWith('git.') ? git : node.startsWith('verification.') ? verification : hook;
    for (const status of ['failed', 'cancelled', 'pending_reconciliation', 'unknown']) expect(event({ node, source, status }).status).toBe(status);
    invalid({ node, source, status: 'running' });
  }
  expect(event({ status: undefined }).status).toBe('unknown');
  invalid({ node: 'session.started', status: undefined });
  invalid({ node: 'execution.failed', status: 'succeeded' });
  expect(event({ node: 'run.paused', status: 'paused' }).status).toBe('paused');
  expect(event({ node: 'run.resumed', status: 'running' }).status).toBe('running');
  expect(event({ node: 'execution.retry.scheduled', status: 'retrying', nextAction: 'request_retry' }).nextAction).toBe('request_retry');
  expect(event({ node: 'execution.waiting_manual', status: 'waiting_manual', nextAction: 'review_approval' }).status).toBe('waiting_manual');
});

it('[case:confirmation] rejects queued Run receipts and unconfirmed or failed notification deliveries', () => {
  for (const status of ['queued', 'succeeded', 'unknown', 'running']) invalid({ node: 'run.started', status, runId: 'run-one', source: state });
  invalid({ node: 'run.started', status: 'running', confirmation: 'execution_entered' });
  invalid({ node: 'run.started', status: 'queued', runId: 'run-one', confirmation: 'execution_entered' });
  expect(event({ node: 'run.started', status: 'running', runId: 'run-one', confirmation: 'execution_entered' }).status).toBe('running');
  invalid({ node: 'notification.delivered', source: notification });
  invalid({ node: 'notification.delivered', source: notification, status: 'failed', confirmation: 'delivery_confirmed' });
  invalid({ node: 'notification.delivered', confirmation: 'delivery_confirmed' });
  invalid({ confirmation: 'delivery_confirmed' });
  expect(event({ node: 'notification.delivered', source: notification, confirmation: 'delivery_confirmed' }).status).toBe('succeeded');
  expect(event({ node: 'notification.delivery.finished', source: notification, status: 'failed' }).status).toBe('failed');
});

it('[case:fields] reuses P09-1 field validation, keeps requirement phase separate and never invents identities or duration', () => {
  const fields = { projectId: 'project', phaseId: 'requirement-phase', featureId: 'feature', taskId: 'task',
    runId: 'run', attemptId: 'attempt', sessionId: 'session', batchId: 'execution-batch', errorCode: 'ECONNRESET', durationMs: 0.5 };
  expect(event(fields)).toMatchObject({ ...fields, stage: 'runtime' });
  for (const key of Object.keys(fields)) {
    for (const value of [null, {}, [], true, -1, NaN, Infinity, '']) invalid({ [key]: value });
  }
  for (const value of [-0.1, '0', null, Infinity, NaN]) invalid({ durationMs: value });
  expect(event({ durationMs: 0 }).durationMs).toBe(0);
  expect(event({ durationMs: undefined })).not.toHaveProperty('durationMs');
  invalid({ phaseId: 'https://private/path' });
  invalid({ runId: 'sk-credential' });
  invalid({ runId: 'x'.repeat(257) });
  invalid({ stage: 'requirement-phase' });
  invalid({ stage: null });
  expect(event({ stage: 'runtime' }).stage).toBe('runtime');
  invalid({ status: 'completed' });
  invalid({ status: null });
  invalid({ nextAction: 'git push origin main' });
  invalid({ nextAction: 'automatic_approval' });
  for (const occurredAt of ['', null, 0, 'invalid', '2026-02-30T12:00:00.000Z', '2026-11-27T12:00:00+00:00']) invalid({ occurredAt });
});

it('[case:version] preserves v1 replay, ignores additive unknown keys and rejects unknown versions and nodes without fallback', () => {
  expect(RUN_OBSERVATION_SCHEMA_VERSION).toBe(1);
  const observed = event();
  expect(projectRunObservation(JSON.parse(JSON.stringify(observed)))).toEqual({ ok: true, event: observed });
  for (const schemaVersion of [undefined, null, 0, 2, '1']) {
    expect(projectRunObservation(input({ schemaVersion }))).toEqual({ ok: false, code: 'unsupported_run_observation_version' });
  }
  for (const node of ['native.unknown', 'arbitrary prompt', '__proto__', 'toString', null]) invalid({ node });
  expect(event({ futureMetadata: { arbitrary: 'PRIVATE' } })).toEqual(observed);
  expect(PUBLIC_EVENT_SCHEMA_VERSION).toBe(1);
  expect(PUBLIC_STATE_EVENT_TYPES).not.toContain('run.started');
  expect(projectRunObservation({ schemaVersion: 1, type: 'task.claimed', payload: {} }).ok).toBe(false);
  expect(projectRunObservation({ schemaVersion: 1, kind: 'message.completed', payload: {} }).ok).toBe(false);
});

it('[case:identity] uses stable source event plus node identities and separates operation revisions, attempts and Host instances', () => {
  const first = event({ source: state });
  expect(first.eventId).toMatch(/^runobs_v1_[a-f0-9]{64}$/);
  expect(event({ source: { ...state, sequence: 15 }, occurredAt: '2026-11-27T13:00:00.000Z', runId: 'enriched' }).eventId).toBe(first.eventId);
  expect(event({ source: state, node: 'feature.closeout.completed' }).eventId).not.toBe(first.eventId);
  expect(event({ source: { ...state, eventId: 'event-two' } }).eventId).not.toBe(first.eventId);
  expect(event({ source: { ...state, streamId: 'root-two' } }).eventId).not.toBe(first.eventId);
  expect(event({ source: hook, attemptId: 'attempt-one' }).eventId)
    .not.toBe(event({ source: { ...hook, sequence: 2 }, attemptId: 'attempt-two' }).eventId);
  expect(event({ source: { ...hook, hostInstanceId: 'host-two' } }).eventId).not.toBe(event().eventId);
  for (const source of [verification, git, notification]) {
    const node = source.kind === 'verification_batch' ? 'verification.finished'
      : source.kind === 'git_operation' ? 'git.commit.completed' : 'notification.delivery.finished';
    const first = event({ node, source });
    expect(event({ node, source: { ...source } }).eventId).toBe(first.eventId);
    expect(event({ node, source: { ...source, operationId: 'operation-two' } }).eventId).not.toBe(first.eventId);
    expect(event({ node, source: { ...source, sequence: 3 } }).eventId).not.toBe(first.eventId);
  }
  expect(event({ node: 'notification.delivery.finished', source: { ...notification, attempt: 2 } }).eventId)
    .not.toBe(event({ node: 'notification.delivery.finished', source: notification }).eventId);
  invalid({ eventId: 'forged-id' });
  expect(projectRunObservation(first)).toEqual({ ok: true, event: first });
  const immutableTime = event();
  const replay = projectRunObservation(JSON.parse(JSON.stringify(immutableTime)));
  expect(replay).toEqual({ ok: true, event: immutableTime });
  expect(event({ source: { ...state, streamId: 'root-one/event-one', eventId: 'suffix' } }).eventId)
    .not.toBe(event({ source: { ...state, streamId: 'root-one', eventId: 'event-one/suffix' } }).eventId);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first.source)).toBe(true);
});

it('[case:source-order] compares only source-local watermarks and rejects unknown or incomplete sources', () => {
  for (const source of [state, verification, git, notification, hook]) {
    expect(compareRunObservationSources(source, { ...source })).toBe(0);
    expect(compareRunObservationSources(source, { ...source, sequence: source.sequence + 1 })).toBe(-1);
    expect(compareRunObservationSources({ ...source, sequence: source.sequence + 1 }, source)).toBe(1);
  }
  for (const [a, b] of [[state, hook], [git, verification], [state, { ...state, streamId: 'other' }],
    [git, { ...git, operationId: 'other' }], [notification, { ...notification, attempt: 2 }],
    [hook, { ...hook, hostInstanceId: 'other' }]] as const) expect(compareRunObservationSources(a, b)).toBeNull();
  for (const source of [undefined, null, {}, { kind: 'unknown', sequence: 1 }, { ...hook, hostInstanceId: undefined },
    { ...state, eventId: undefined }, { ...state, streamId: undefined }, { ...git, operationId: undefined },
    ...[-1, 0.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '1'].map(sequence => ({ ...hook, sequence }))]) invalid({ source });
  for (const attempt of [0, -1, undefined, 0.1, Infinity]) invalid({ node: 'notification.delivery.finished', source: { ...notification, attempt } });
  invalid({ node: 'verification.finished', source: hook });
  invalid({ node: 'git.push.completed', source: state });
});

it('[case:safety] excludes bodies, credentials and arbitrary errors without invoking input hooks', () => {
  const privateBody: Record<string, unknown> = { prompt: 'PRIVATE_PROMPT' }; privateBody.self = privateBody;
  const observed = event({ prompt: privateBody, modelOutput: 'PRIVATE_MODEL_OUTPUT', code: 'PRIVATE_CODE',
    credentials: 'Bearer sk-private', error: new Error('PRIVATE_ERROR'), message: 'PRIVATE_MESSAGE', stack: 'PRIVATE_STACK',
    facts: privateBody, phase: 'PRIVATE_PHASE', provider: 'PRIVATE_PROVIDER' });
  expect(JSON.stringify(observed)).not.toMatch(/PRIVATE|Bearer|sk-private|prompt|modelOutput|credentials|stack/);
  let called = 0;
  const accessor = Object.defineProperty(input(), 'runId', { get() { called++; throw new Error('PRIVATE'); } });
  const sourceAccessor = Object.defineProperty({ ...hook }, 'sequence', { get() { called++; return 1; } });
  for (const hostile of [accessor, input({ source: sourceAccessor }), Object.assign(input(), { toJSON() { called++; return 'PRIVATE'; } }),
    new Proxy({}, { ownKeys() { throw new Error('PRIVATE'); } }), null, [], new Error('PRIVATE')]) {
    expect(() => projectRunObservation(hostile)).not.toThrow();
    expect(projectRunObservation(hostile).ok).toBe(false);
  }
  const extra = Object.defineProperty(input(), 'prompt', { get() { called++; return 'PRIVATE'; } });
  expect(projectRunObservation(extra).ok).toBe(true);
  const inherited = Object.assign(Object.create({ runId: 'inherited', durationMs: 0 }), input());
  expect(projectRunObservation(inherited)).toEqual({ ok: true, event: event() });
  expect(called).toBe(0);
  const source = { ...hook };
  const snapshot = event({ source });
  source.hostInstanceId = 'mutated';
  expect(snapshot.source).toEqual(hook);
});

it('[case:logging] maps common fields through the delivered P09-1 safe port and retains controlled action hints', () => {
  const observed = event({ source: verification, node: 'verification.finished', status: 'failed',
    phaseId: 'requirement-phase', runId: 'run-one', batchId: 'execution-batch', nextAction: 'inspect_failure', errorCode: 'check_failed' });
  const fields = runObservationLogFields(observed);
  expect(fields).toMatchObject({ eventId: observed.eventId, phaseId: 'requirement-phase', runId: 'run-one',
    batchId: 'execution-batch', operationId: 'verification-one', sequence: 2, stage: 'verification', status: 'failed',
    errorCode: 'check_failed', facts: { result: { status: 'inspect_failure' } } });
  expect(fields).not.toHaveProperty('durationMs');
  expect(fields).not.toHaveProperty('sourceRevision');
  expect(projectLogFields(fields)).toEqual({ ok: true, fields });
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } }, clock: () => new Date(time) });
  logger.log('info', observed.node, fields!);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ event: 'verification.finished', schemaVersion: 1, ...fields });
  expect(runObservationLogFields({ ...observed, eventId: 'forged' })).toBeNull();
  expect(runObservationLogFields(event())).toMatchObject({ hostInstanceId: 'host-one' });
  // The existing structured log is a summary, never an observation decoder or source of facts.
  expect(projectRunObservation(records[0]).ok).toBe(false);
});
