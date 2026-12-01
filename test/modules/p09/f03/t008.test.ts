import { describe, expect, it, vi } from 'vitest';
import { aggregateUsage, buildUsageProjection, normalizeUsageObservations, type UsageProjectionRecord } from '../../../../packages/core/src/application/usage-normalization.js';
import { projectTraceUsage, readReportTraceUsage } from '../../../../packages/core/src/application/run-trace-usage.js';
import { createRunTraceObserver } from '../../../../packages/core/src/application/run-trace.js';
import { projectRunObservation } from '../../../../packages/core/src/application/run-observation.js';
import type { FeatureExecutionReport } from '../../../../packages/core/src/application/feature-execution-report.js';
import type { RunTraceAttributes, RunTraceSink } from '../../../../packages/core/src/ports/run-trace.js';

function row(eventId = 'e1', extra: Partial<UsageProjectionRecord> = {}): UsageProjectionRecord {
  const record = { featureId: 'feature', taskId: 'task', runId: 'run',
    identity: { runtime: 'pi', provider: 'provider-a', model: 'model-a', attemptId: 'attempt', sessionId: 'session',
      invocationId: 'invocation', requestId: 'request', messageId: null, eventId, providerSessionId: null, providerRequestId: null, recovery: 'new' },
    usage: { basis: 'reported', inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 1,
      reasoningTokens: 3, providerTotalTokens: 110, costUsdMicros: null, accounting: 'incremental', coverage: 'reported',
      cacheReadIncludedInInput: true, cacheWriteIncludedInInput: true, reasoningIncludedInOutput: true }, ...extra };
  return { ...record, identity: { ...record.identity, eventId } } as UsageProjectionRecord;
}
const attrs = (rows: readonly UsageProjectionRecord[]) => projectTraceUsage('run', aggregateUsage(normalizeUsageObservations(rows)));

describe('f03 t008 existing usage to trace', () => {
  it('maps every known dimension without adding cache/reasoning to input/output or inventing retry zero', () => {
    const mapped = attrs([row()]);
    expect(mapped).toMatchObject({ 'usage.scope': 'run', 'usage.overlapping': true, 'usage.inputTokens': 100,
      'usage.outputTokens': 10, 'usage.cacheReadTokens': 20, 'usage.cacheWriteTokens': 1, 'usage.reasoningTokens': 3,
      'usage.providerTotalTokens': 110, 'usage.provider': 'provider-a', 'usage.model': 'model-a', 'usage.basis': 'reported' });
    expect(mapped['usage.requestRetryCount']).toBeUndefined();
    expect(mapped['usage.gaps']).toContain('request_retry_unknown');
  });
  it.each(['original', 'reversed'] as const)('retains final replacement and replay decisions in %s order', order => {
    const a = row();
    const final = row('final', { kind: 'attempt', final: true, usage: { ...a.usage, inputTokens: 150, accounting: 'cumulative' } });
    const records = [a, a, final];
    if (order === 'reversed') records.reverse();
    expect(attrs(records)['usage.inputTokens']).toBe(150);
    expect(attrs(records)['usage.inputTokens']).toBe(buildUsageProjection(records).runs[0].aggregate.totals.inputTokens);
  });
  it('uses the shared normalization for cumulative increments, resume baselines and native parent summaries', () => {
    const first = row('one', { usage: { ...row().usage, accounting: 'cumulative' } });
    const second = row('two', { usage: { ...first.usage, inputTokens: 140 } });
    const replay = row('replay', { identity: { ...row().identity, recovery: 'resume', requestId: 'resumed' }, usage: { ...first.usage, inputTokens: 300 } });
    const parent = row('parent', { observationKey: 'parent', kind: 'attempt', final: true });
    const child = row('child', { parentObservationKey: 'parent', identity: { ...row().identity, sessionId: 'child' } });
    for (const rows of [[first, second], [first, second, replay], [parent, child]]) {
      const expected = aggregateUsage(normalizeUsageObservations(rows));
      expect(attrs(rows)['usage.inputTokens']).toBe(expected.totals.inputTokens ?? undefined);
      expect(attrs(rows)['usage.coverage']).toBe(expected.coverage);
    }
  });
  it('preserves separate attempts, failed/fallback model attribution and excludes same-call model ambiguity', () => {
    const next = row('next', { identity: { ...row().identity, attemptId: 'next', sessionId: 'next-session', invocationId: 'next-call', requestId: 'next-request', provider: 'provider-b', model: 'model-b' } });
    const p = buildUsageProjection([row(), next]);
    expect(projectTraceUsage('attempt', p.attempts.find(a => a.id === 'next')!.aggregate)['usage.model']).toBe('model-b');
    expect(attrs([row(), next])['usage.inputTokens']).toBe(200);
    expect(attrs([row(), next])['usage.model']).toBeUndefined();
    expect(attrs([row(), next])['usage.attribution']).toBe('multiple');
    const switched = row('switch', { identity: { ...row().identity, model: 'model-b' } });
    expect(attrs([row(), switched])['usage.inputTokens']).toBe(buildUsageProjection([row(), switched]).runs[0].aggregate.totals.inputTokens);
  });
  it('omits missing, unsafe and overflowing values with explicit gaps', () => {
    const missing = row('missing', { usage: { ...row().usage, inputTokens: null, outputTokens: null } });
    expect(attrs([missing])['usage.inputTokens']).toBeUndefined();
    expect(attrs([missing])['usage.completeness']).toBe('partial');
    const huge = row('huge', { usage: { ...row().usage, inputTokens: Number.MAX_SAFE_INTEGER } });
    const more = row('more', { identity: { ...row().identity, requestId: 'other' } });
    const mapped = attrs([huge, more]);
    expect(mapped['usage.inputTokens']).toBeUndefined();
    expect(mapped['usage.gaps']).toContain('unsafe_tokens');
    expect(Object.keys(mapped).length).toBeLessThanOrEqual(24);
    expect(Object.values(mapped).every(v => v !== null && (typeof v !== 'number' || Number.isSafeInteger(v)))).toBe(true);
  });
  it('projects session and task scopes only after shared de-duplication', () => {
    const parent = row('p', { observationKey: 'p', kind: 'attempt', final: true });
    const child = row('c', { parentObservationKey: 'p', identity: { ...row().identity, sessionId: 'child' } });
    const p = buildUsageProjection([parent, child]);
    expect(p.sessions.find(s => s.id === 'child')!.aggregate.countedObservations).toBe(0);
    expect(projectTraceUsage('task', p.tasks[0].aggregate)['usage.scope']).toBe('task');
    expect(p.sessions.find(s => s.id === 'session')!.aggregate.totals.inputTokens).toBe(p.runs[0].aggregate.totals.inputTokens);
  });
  it('does not attribute a cross-run task total to a single run', () => {
    const first = row();
    const second = row('second', { runId: 'other-run', identity: { ...row().identity, attemptId: 'other-attempt', sessionId: 'other-session', invocationId: 'other-call', requestId: 'other-request' } });
    const report = { feature: { featureId: 'feature' }, usage: buildUsageProjection([first, second]), sessions: [], planningAttempts: [],
      tasks: [{ attempts: [
        { id: 'attempt', projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task' },
        { id: 'other-attempt', projectId: 'project', featureId: 'feature', runId: 'other-run', taskId: 'task' },
      ] }] } as unknown as FeatureExecutionReport;
    expect(readReportTraceUsage(report, { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task' }, 'task')).toBeUndefined();
  });
  it('rejects report ownership mismatch and separates business attempts from unknown request retries', () => {
    const p = buildUsageProjection([row()]);
    const report = { feature: { featureId: 'feature' }, usage: p,
      sessions: [{ id: 'session', attemptId: 'attempt' }], planningAttempts: [],
      tasks: [{ attempts: [{ id: 'attempt', projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', number: 2, status: 'failed' }] }] } as unknown as FeatureExecutionReport;
    const ids = { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session' };
    expect(readReportTraceUsage(report, ids, 'session')).toMatchObject({ 'usage.inputTokens': 100, 'usage.businessAttemptCount': 1 });
    expect(readReportTraceUsage(report, { ...ids, projectId: 'other' }, 'session')).toBeUndefined();
    expect(readReportTraceUsage(report, { ...ids, runId: 'other' }, 'attempt')).toBeUndefined();
    expect(readReportTraceUsage(report, { ...ids, sessionId: 'foreign' }, 'session')).toBeUndefined();
  });
});

function trace(readUsage: NonNullable<Parameters<typeof createRunTraceObserver>[0]>['readUsage'], maxActive = 10) {
  const spans: { name: string; end?: RunTraceAttributes }[] = [];
  const sink: RunTraceSink = { start(input) { const span = { name: input.name, end: undefined as RunTraceAttributes | undefined }; spans.push(span);
    return { context: () => ({ traceId: '1'.repeat(32), spanId: spans.length.toString(16).padStart(16, '0'), sampled: true }), event() {}, end(_at, a) { span.end = a; } }; } };
  const observer = createRunTraceObserver({ sink, nowUtcMs: () => 5000, readUsage, limits: { maxActive } });
  let sequence = 0;
  const ids = { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session' };
  const send = (node: string, extra: object = {}) => {
    const n = ++sequence;
    const p = projectRunObservation({ schemaVersion: 1, projectId: ids.projectId, featureId: ids.featureId, runId: ids.runId,
      node, status: 'succeeded', occurredAt: new Date(1000 + n).toISOString(), source: { kind: 'state_event', streamId: 'stream', eventId: `e${n}`, sequence: n }, ...extra });
    if (!p.ok) throw Error(p.code); observer.observe(p.event);
  };
  send('run.started', { status: 'running', confirmation: 'execution_entered' });
  send('task.claimed', { taskId: ids.taskId, attemptId: ids.attemptId });
  send('session.started', { ...ids, status: 'running' });
  const finish = () => { send('session.finished', ids); observer.finishAttempt({ projectId: ids.projectId, featureId: ids.featureId, runId: ids.runId, taskId: ids.taskId, attemptId: ids.attemptId, status: 'failed', occurredAt: new Date(2000).toISOString(), source: { kind: 'state_event', streamId: 'stream', eventId: 'result', sequence: 30 } }); send('run.finished'); };
  return { observer, spans, finish, send };
}
it('reads a frozen usage view for actual Session/Attempt/Run ends, once per scope', async () => {
  const calls: string[] = [];
  const f = trace(async (_ids, scope) => { calls.push(scope); return projectTraceUsage(scope, aggregateUsage(normalizeUsageObservations([row()]))); });
  f.finish(); f.finish();
  await Promise.resolve(); await Promise.resolve();
  expect(calls).toEqual(['session', 'attempt', 'run']);
  expect(f.spans.map(s => s.end?.['usage.scope'])).toEqual(['run', 'attempt', 'session']);
  expect(f.spans.find(s => s.name === 'shiploop.task_attempt')!.end?.status).toBe('failed');
  f.observer.close();
});
it('isolates rejected reads and closes pending reads without blocking or double-ending', async () => {
  const f = trace(async () => { throw Error('unavailable'); }); f.finish();
  await Promise.resolve(); await Promise.resolve();
  expect(f.spans.every(s => s.end?.['usage.gaps'] === 'reader_unavailable')).toBe(true);
  f.observer.close();
  const pending = trace(() => new Promise(() => {})); pending.finish(); pending.observer.close();
  expect(pending.spans.every(s => s.end?.['usage.gaps'] === 'reader_closed')).toBe(true);
});

it('bounds outstanding reads and times out stalled reads', async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const f = trace(() => { calls++; return new Promise(() => {}); }, 3);
    f.finish();
    f.send('run.started', { runId: 'next-run', status: 'running', confirmation: 'execution_entered' });
    f.send('run.finished', { runId: 'next-run' });
    expect(calls).toBe(3);
    expect(f.spans.at(-1)?.end?.['usage.gaps']).toBe('reader_capacity');
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.spans.slice(0, 3).every(s => s.end?.['usage.gaps'] === 'reader_timeout')).toBe(true);
    f.send('run.started', { runId: 'third-run', status: 'running', confirmation: 'execution_entered' });
    f.send('run.finished', { runId: 'third-run' });
    expect(calls).toBe(3); // A timed-out underlying read still occupies capacity.
    f.observer.close();
  } finally { vi.useRealTimers(); }
});

it('reuses verified report facts for failed/cancelled history and confirmed summary fallback without writes', async () => {
  const { BUDGET, openBudgetFixture } = await import('../../../helpers/p03-3/budget-fixture.js');
  const { reportAttempt, reportQueries, reportDatabaseSnapshot } = await import('../../../helpers/p03-10/report-fixture.js');
  const f = await openBudgetFixture(BUDGET, [{ id: 't-1', title: 'one', acceptance: { criteria: ['trace usage'] }, dependsOn: [] }]);
  try {
    const runId = (await f.start()).runId!;
    const first = reportAttempt(f, { id: 'failed-one', runId, status: 'failed' });
    reportAttempt(f, { id: 'cancelled-two', runId, status: 'cancelled', number: 2 });
    const summary = { schemaVersion: 1, inputTokens: 100, outputTokens: 10, costMicros: null, currency: null,
      cacheReadTokens: 20, cacheWriteTokens: 1, cacheReadIncludedInInput: true, cacheWriteIncludedInInput: true };
    f.session.database.prepare('UPDATE attempts SET usage_summary=? WHERE id=?').run(JSON.stringify(summary), first.id);
    const before = reportDatabaseSnapshot(f);
    const report = await reportQueries(f).getFeatureReport(f.owner, { projectId: f.projectId, featureId: f.featureId });
    const ids = { projectId: f.projectId, featureId: f.featureId, runId };
    const attempt = readReportTraceUsage(report, { ...ids, taskId: 't-1', attemptId: first.id }, 'attempt');
    expect(attempt).toMatchObject({ 'usage.inputTokens': 100, 'usage.cacheReadTokens': 20, 'usage.cacheWriteTokens': 1 });
    expect(readReportTraceUsage(report, ids, 'run')).toMatchObject({ 'usage.businessAttemptCount': 2 });
    expect(reportDatabaseSnapshot(f)).toEqual(before);
  } finally { f.close(); }
});
