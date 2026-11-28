import { expect, it } from 'vitest';
import { resolveProgressIdentity } from '../../../packages/core/src/application/execution-progress-identity.ts';
import type { ProgressIdentityReader } from '../../../packages/core/src/application/execution-progress-identity.ts';
import { projectCommittedProgressEvent, PROGRESS_NODE_SOURCES } from '../../../packages/core/src/application/execution-progress-projection.ts';
import { projectVerificationProgress, projectNotificationProgress } from '../../../packages/core/src/application/execution-progress-operation-facts.ts';
import { runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';
import { createProgressEmitter } from '../../../packages/core/src/application/execution-progress-emitter.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

const reader: ProgressIdentityReader = {
  run: (p, id) => p === 'p' && ['old', 'new'].includes(id) ? { id, projectId: 'p', featureId: 'f', batchId: `batch-${id}` } : undefined,
  attempt: (p, id) => p === 'p' && ['a-old', 'a-new'].includes(id)
    ? { id, projectId: 'p', runId: id === 'a-old' ? 'old' : 'new', taskId: 't', sessionId: `s-${id}` } : undefined,
  session: (p, id) => p === 'p' && id === 's-a-old' ? { id, projectId: 'p', attemptId: 'a-old' } : undefined,
  taskFeature: (p, id) => p === 'p' && id === 't' ? 'f' : undefined,
};
const fact = Object.freeze({ id: 'event-old', sequence: 12, aggregate_revision: 2, event_type: 'work.session.updated',
  aggregate_type: 'session', aggregate_id: 's-a-old', occurred_at: 1000 });
const context = Object.freeze({ projectId: 'p', featureId: 'f', runId: 'old', taskId: 't', attemptId: 'a-old', sessionId: 's-a-old', batchId: 'batch-old' });

it('[case:exact-relations] resolves frozen session/attempt relations to the old Run despite a newer Run', () => {
  expect(resolveProgressIdentity({ projectId: 'p', sessionIds: ['s-a-old'] }, reader)).toMatchObject({ ok: true, run: { id: 'old' }, attemptId: 'a-old', taskId: 't' });
  expect(resolveProgressIdentity({ projectId: 'p', attemptIds: ['a-old'] }, reader)).toMatchObject({ ok: true, run: { id: 'old' } });
  expect(resolveProgressIdentity({ projectId: 'p', attemptIds: ['a-old'] }, reader)).not.toHaveProperty('sessionId');
  expect(resolveProgressIdentity({ projectId: 'p', sessionIds: ['s-a-old'] }, {
    ...reader, attempt: (p, id) => { const a = reader.attempt(p, id); return a && { ...a, sessionId: 'newer-session-pointer' }; },
  })).toMatchObject({ ok: true, run: { id: 'old' }, sessionId: 's-a-old' });
});
it('[case:unknown-relations] never searches current/latest execution for Feature or Task only events', () => {
  expect(resolveProgressIdentity({ projectId: 'p', taskIds: ['t'], featureIds: ['f'] }, reader)).toEqual({ ok: false, code: 'progress_identity_unknown' });
  expect(resolveProgressIdentity({ projectId: 'p', runIds: ['missing'], attemptIds: ['a-new'] }, reader)).toEqual({ ok: false, code: 'progress_identity_mismatch' });
  expect(resolveProgressIdentity({ projectId: 'p', sessionIds: ['missing'] }, reader)).toEqual({ ok: false, code: 'progress_identity_unknown' });
  expect(resolveProgressIdentity({ projectId: 'p', sessionIds: ['chat'], attemptIds: ['a-old'] }, {
    ...reader, session: () => ({ id: 'chat', projectId: 'p', attemptId: null }),
  })).toEqual({ ok: false, code: 'progress_identity_unknown' });
});
it('[case:reject-conflicts] rejects conflicting frozen columns, payload, operation and task/feature ownership', () => {
  for (const refs of [ { runIds: ['old', 'new'] }, { runIds: ['new'], attemptIds: ['a-old'] },
    { runIds: ['old'], featureIds: ['other'] }, { runIds: ['old'], taskIds: ['other-task'] },
    { attemptIds: ['a-new'], sessionIds: ['s-a-old'] }, { taskIds: ['t', 'other-task'], runIds: ['old'] } ]) {
    expect(resolveProgressIdentity({ projectId: 'p', ...refs }, reader).ok).toBe(false);
  }
});
it('[case:project-isolation] rejects cross-project or dishonest reader results at each identity level', () => {
  expect(resolveProgressIdentity({ projectId: 'other', runIds: ['old'] }, reader).ok).toBe(false);
  for (const override of [
    { run: () => ({ id: 'old', projectId: 'other', featureId: 'f', batchId: 'batch-old' }) },
    { attempt: () => ({ id: 'a-old', projectId: 'other', runId: 'old', taskId: 't', sessionId: null }) },
    { session: () => ({ id: 's-a-old', projectId: 'other', attemptId: 'a-old' }) },
    { taskFeature: () => 'other-feature' },
    { attempt: () => ({ id: 'a-old', projectId: 'p', featureId: 'other-feature', runId: 'old', taskId: 't', sessionId: null }) },
  ]) expect(resolveProgressIdentity({ projectId: 'p', runIds: ['old'], attemptIds: ['a-old'], sessionIds: ['s-a-old'], taskIds: ['t'] }, { ...reader, ...override }).ok).toBe(false);
});
it('[case:reader-failure] contains one reader failure and leaves later independent associations available', () => {
  expect(resolveProgressIdentity({ projectId: 'p', runIds: ['old'] }, { ...reader, run() { throw Error('private detail'); } }))
    .toEqual({ ok: false, code: 'progress_identity_unavailable' });
  expect(resolveProgressIdentity({ projectId: 'p', runIds: ['new'] }, reader).ok).toBe(true);
});
it('[case:history-replay] keeps stable source identities across duplicates, out-of-order reads and metadata enrichment', () => {
  const first = projectCommittedProgressEvent(fact, { status: 'started', body: 'PRIVATE' }, context, 'root-1')!;
  expect(first).toMatchObject({ node: 'session.started', status: 'running', occurredAt: '1970-01-01T00:00:01.000Z', runId: 'old' });
  const later = projectCommittedProgressEvent({ ...fact, id: 'event-new', sequence: 13 }, { status: 'ended' }, context, 'root-1')!;
  expect(later.eventId).not.toBe(first.eventId);
  expect(projectCommittedProgressEvent({ ...fact }, { status: 'started' }, { ...context, phaseId: 'phase' }, 'root-1')!.eventId).toBe(first.eventId);
  expect(projectCommittedProgressEvent(fact, { status: 'started' }, context, 'root-2')!.eventId).not.toBe(first.eventId);
  expect(JSON.stringify(first)).not.toContain('PRIVATE');
});
it('[case:session-finished-facts] projects the frozen Runtime, recording and stop facts without implying Task or Feature success', () => {
  const projected = projectCommittedProgressEvent(fact, {
    status: 'ended', runtimeStatus: 'completed', recordingComplete: true,
    stopConfirmed: false, executionVersion: 3, durationMs: 42,
  }, context, 'root')!;
  expect(projected).toMatchObject({ node: 'session.finished', status: 'succeeded', executionVersion: 3,
    runtimeStatus: 'completed', recordingComplete: true, stopConfirmed: false, durationMs: 42 });
  expect(projected).not.toHaveProperty('taskPassed');
  expect(projected).not.toHaveProperty('featureDelivered');
  expect(runObservationLogFields(projected)).toMatchObject({ facts: { result: {
    executionVersion: 3, runtimeStatus: 'completed', recordingComplete: true, stopConfirmed: false,
  } } });
});

it('[case:session-finished-unknown] keeps missing Runtime facts unknown instead of inferring success', () => {
  const projected = projectCommittedProgressEvent(fact, { status: 'ended' }, context, 'root')!;
  expect(projected).toMatchObject({ node: 'session.finished', status: 'unknown' });
  expect(projected).not.toHaveProperty('runtimeStatus');
  expect(projected).not.toHaveProperty('recordingComplete');
  expect(projected).not.toHaveProperty('stopConfirmed');
});
it('[case:no-inferred-success] does not infer completion from admission, session end, or missing status', () => {
  expect(projectCommittedProgressEvent({ ...fact, event_type: 'execution.run.dispatched' }, {}, context, 'root')).toBeUndefined();
  expect(projectCommittedProgressEvent({ ...fact, event_type: 'execution.run.resumed' }, { resumed: true }, context, 'root')).toMatchObject({ node: 'run.resume.requested', status: 'pending_reconciliation' });
  expect(projectCommittedProgressEvent(fact, { status: 'ended' }, context, 'root')).toMatchObject({ node: 'session.finished', status: 'unknown' });
  expect(projectCommittedProgressEvent({ ...fact, event_type: 'execution.run.ended' }, {}, context, 'root')).toMatchObject({ node: 'run.finished', status: 'unknown', nextAction: 'reconcile' });
  expect(projectCommittedProgressEvent({ ...fact, event_type: 'task.action_required' }, {}, context, 'root')).toMatchObject({ node: 'execution.waiting_manual', status: 'waiting_manual', nextAction: 'review_approval' });
  expect(projectCommittedProgressEvent({ ...fact, event_type: 'execution.run.cancelling' }, {}, context, 'root')).toMatchObject({ node: 'run.cancel.requested', status: 'pending_reconciliation', nextAction: 'wait' });
});
it('[case:operation-revision] uses the frozen Git event revision, never the newest operation revision for history', () => {
  const gitEvent = { ...fact, event_type: 'git.operation.settled', aggregate_type: 'git_operation', aggregate_id: 'git-old' };
  const git = { id: 'git-old', revision: 7, operation_type: 'task_commit' };
  const projected = projectCommittedProgressEvent(gitEvent, { status: 'unknown' }, context, 'root', git)!;
  expect(projected).toMatchObject({ node: 'git.commit.completed', status: 'pending_reconciliation', source: { sequence: 2 } });
  expect(projectCommittedProgressEvent(gitEvent, { status: 'unknown' }, context, 'root', { ...git, revision: 10 })!.eventId).toBe(projected.eventId);
  expect(projectCommittedProgressEvent({ ...gitEvent, aggregate_revision: undefined }, {}, context, 'root', git)).toBeUndefined();
  expect(projectCommittedProgressEvent(gitEvent, {}, context, 'root', { ...git, id: 'other' })).toBeUndefined();
  expect(PROGRESS_NODE_SOURCES['verification.finished']).toBe('verification_batch');
});
it('[case:verification-facts] projects exact batch identity, immutable start revision and terminal result without inferring Task/Git success', () => {
  const batch = Object.freeze({ id: 'v-old', revision: 2, status: 'passed', started_at: 1000, ended_at: 2000 });
  const first = projectVerificationProgress(batch, context, 'root');
  expect(first).toMatchObject([
    { node: 'verification.started', status: 'running', attemptId: 'a-old', source: { operationId: 'v-old', sequence: 1 } },
    { node: 'verification.finished', status: 'succeeded', durationMs: 1000, source: { operationId: 'v-old', sequence: 2 } },
  ]);
  expect(projectVerificationProgress({ ...batch, status: 'failed' }, context, 'root')[0]!.eventId).toBe(first[0]!.eventId);
  expect(projectVerificationProgress({ ...batch, started_at: null, ended_at: null }, context, 'root')).toEqual([]);
  expect(projectVerificationProgress({ ...batch, status: 'running', ended_at: null }, context, 'root')).toHaveLength(1);
  expect(projectVerificationProgress({ ...batch, id: 'v-new' }, { ...context, runId: 'new', attemptId: 'a-new' }, 'root')[1]!.eventId).not.toBe(first[1]!.eventId);
});
it('[case:notification-receipts] requires a persisted successful receipt and distinguishes delivery attempts from Work Attempt', () => {
  const result = Object.freeze({ delivery_id: 'delivery-old', attempt: 1, outcome: 'succeeded', occurred_at: 2000, receipt: '{}' });
  const first = projectNotificationProgress(result, context, 'root')!;
  expect(first).toMatchObject({ node: 'notification.delivered', status: 'succeeded', confirmation: 'delivery_confirmed',
    attemptId: 'a-old', source: { kind: 'notification_delivery', attempt: 1, sequence: 1 } });
  expect(projectNotificationProgress({ ...result, receipt: null }, context, 'root')).toMatchObject({ node: 'notification.delivery.finished', status: 'unknown' });
  expect(projectNotificationProgress({ ...result, outcome: 'failed', receipt: null }, context, 'root')).toMatchObject({ node: 'notification.delivery.finished', status: 'failed' });
  expect(projectNotificationProgress({ ...result, outcome: 'pending' }, context, 'root')).toBeUndefined();
  expect(projectNotificationProgress({ ...result, attempt: 2 }, context, 'root')!.eventId).not.toBe(first.eventId);
  expect(projectNotificationProgress(result, context, 'root')!.eventId).toBe(first.eventId);
});
it('[case:single-emission] adds node identity to one P09-1 summary and retains the legacy text', () => {
  const records: StructuredLogRecord[] = [], lines: string[] = [];
  const observation = projectCommittedProgressEvent(fact, { status: 'started' }, context, 'root')!;
  const logger = createStructuredLogger({ sink: { write(record) { records.push(record); } } });
  createProgressEmitter({ logger, append: (_id, line) => { lines.push(line); } })({ ...context,
    at: 1000, node: 'Session started', detail: 'event=12', identity: 'P09-F02-T002', observation });
  expect(records).toHaveLength(1); expect(lines).toHaveLength(1);
  expect(records[0]).toMatchObject({ event: 'execution.progress.session_started', eventId: observation.eventId, runId: 'old', status: 'running' });
  expect(lines[0]).toContain('Session started | event=12 runId=old');
});
it('[case:async-sink-isolation] contains asynchronous sink rejection without changing the caller result', async () => {
  let failures = 0;
  const logger = { child: () => logger, log: () => Promise.reject(new Error('closed')) };
  const emit = createProgressEmitter({ logger: logger as any, onError: () => { failures++; } });
  expect(() => emit({ ...context, at: 1000, node: 'Run state', detail: 'status=running', identity: 'T002' })).not.toThrow();
  await Promise.resolve();
  await Promise.resolve();
  expect(failures).toBe(1);
});

it('[case:sink-isolation] a failing structured sink or text sink never blocks the other destination', () => {
  const observation = projectCommittedProgressEvent(fact, { status: 'started' }, context, 'root')!;
  const summary = { ...context, at: 1000, node: 'Session started', detail: 'event=12', identity: 'T002', observation };
  let texts = 0, logs = 0;
  const logger = { child: () => logger, log: () => { throw Error('sink'); } };
  expect(() => createProgressEmitter({ logger, append() { texts++; }, onError() { throw Error('callback'); } })(summary)).not.toThrow();
  expect(texts).toBe(1);
  const healthy = { child: () => healthy, log: () => { logs++; } };
  expect(() => createProgressEmitter({ logger: healthy, append() { throw Error('disk'); } })(summary)).not.toThrow();
  expect(logs).toBe(1);
});
