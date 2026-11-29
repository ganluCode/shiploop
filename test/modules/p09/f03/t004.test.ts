import { expect, it } from 'vitest';
import { createRunTraceObserver } from '../../../../packages/core/src/application/run-trace.ts';
import { projectRunObservation } from '../../../../packages/core/src/application/run-observation.ts';
import type { RunObservationInput } from '../../../../packages/core/src/ports/run-observation.ts';
import type { RunTraceSink } from '../../../../packages/core/src/ports/run-trace.ts';

it('projects a committed Session as a child of its exact Attempt and retains independent finish facts', () => {
  const spans: { name: string; parent?: string; attrs: Record<string, unknown>; end?: Record<string, unknown> }[] = [];
  const sink: RunTraceSink = { start(input) {
    const entry = { name: input.name, parent: input.parent?.spanId, attrs: { ...input.attributes }, end: undefined as Record<string, unknown> | undefined };
    spans.push(entry);
    const spanId = String(spans.length).padStart(16, '0');
    return { context: () => ({ traceId: '1'.repeat(32), spanId, sampled: true }), event() {}, end(_at, attrs) { entry.end = { ...attrs }; } };
  } };
  const observer = createRunTraceObserver({ sink, nowUtcMs: () => 10000 });
  let seq = 0;
  const send = (node: RunObservationInput['node'], extra: Partial<RunObservationInput>) => {
    const n = ++seq;
    const result = projectRunObservation({ schemaVersion: 1, node, projectId: 'project', featureId: 'feature', runId: 'run',
      occurredAt: new Date(1000 + n).toISOString(), source: { kind: 'state_event', streamId: 'stream', eventId: `e${n}`, sequence: n }, ...extra });
    if (!result.ok) throw Error(result.code);
    observer.observe(result.event);
    return result.event;
  };
  send('run.started', { status: 'running', confirmation: 'execution_entered' });
  send('task.claimed', { status: 'succeeded', taskId: 'task', attemptId: 'attempt' });
  const ids = { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session' };
  const attempt = observer.context({ ...ids, sessionId: undefined });
  const start = send('session.started', { ...ids, status: 'running' });
  observer.observe(start);
  expect(observer.context(ids)?.spanId).not.toBe(attempt?.spanId);
  expect(spans.find(s => s.name === 'shiploop.session')?.parent).toBe(attempt?.spanId);
  const finish = send('session.finished', { ...ids, status: 'cancelled', runtimeStatus: 'cancelled', recordingComplete: false, stopConfirmed: false });
  observer.observe(finish);
  expect(spans.filter(s => s.name === 'shiploop.session')).toHaveLength(1);
  expect(spans.find(s => s.name === 'shiploop.session')?.end).toMatchObject({ status: 'cancelled', runtimeStatus: 'cancelled', recordingComplete: false, stopConfirmed: false });
  observer.close();
});
