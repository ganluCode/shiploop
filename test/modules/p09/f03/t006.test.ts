import { describe, expect, it } from 'vitest';
import { createRunTraceObserver } from '../../../../packages/core/src/application/run-trace.js';
import { projectRunObservation } from '../../../../packages/core/src/application/run-observation.js';
import type { RunTraceAttributes, RunTraceSink } from '../../../../packages/core/src/ports/run-trace.js';

describe('delivery trace projection', () => {
  it('projects frozen operation outcomes once with an explicit task parent and no invented duration', () => {
    const spans: { name: string; at: number; attrs: RunTraceAttributes; parent?: string; end?: RunTraceAttributes }[] = [];
    const sink: RunTraceSink = { start(input) {
      const span = { name: input.name, at: input.at, attrs: input.attributes, parent: input.parent?.spanId, end: undefined as RunTraceAttributes | undefined };
      spans.push(span); const id = spans.length.toString(16).padStart(16, '0');
      return { context: () => ({ traceId: '1'.repeat(32), spanId: id, sampled: true }), event() {}, end(_at, attrs) { span.end = attrs; } };
    } };
    const observer = createRunTraceObserver({ sink, nowUtcMs: () => 3000 });
    const ids = { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', attemptId: 'attempt' };
    const add = (input: object) => { const p = projectRunObservation(input); if (!p.ok) throw Error(p.code); observer.observe(p.event); return p.event; };
    add({ schemaVersion: 1, node: 'run.started', status: 'running', confirmation: 'execution_entered', occurredAt: new Date(1000).toISOString(), ...ids, source: { kind: 'state_event', streamId: 'stream', eventId: 'run', sequence: 1 } });
    add({ schemaVersion: 1, node: 'task.claimed', status: 'succeeded', occurredAt: new Date(1100).toISOString(), ...ids, source: { kind: 'state_event', streamId: 'stream', eventId: 'claim', sequence: 2 } });
    const event = add({ schemaVersion: 1, node: 'git.commit.completed', status: 'succeeded', deliveryOutcome: 'no_change', occurredAt: new Date(1200).toISOString(), ...ids, source: { kind: 'git_operation', streamId: 'stream', operationId: 'operation', sequence: 2 } });
    observer.observe(event);
    expect(spans.filter(s => s.name === 'shiploop.git.commit')).toEqual([{ name: 'shiploop.git.commit', at: 1200, parent: '0000000000000002', attrs: expect.objectContaining({ gitOperationId: 'operation', stage: 'delivery', point: true, partial: true }), end: expect.objectContaining({ status: 'succeeded', deliveryOutcome: 'no_change' }) }]);
    observer.close();
  });
  it('projects state-event closeout receipts with their frozen run ownership', () => {
    const names: string[] = [];
    const sink: RunTraceSink = { start(input) { names.push(input.name); return { context: () => undefined, event() {}, end() {} }; } };
    const observer = createRunTraceObserver({ sink, nowUtcMs: () => 3000 });
    const p = projectRunObservation({ schemaVersion: 1, node: 'feature.closeout.completed', status: 'succeeded',
      closeoutStatus: 'completed', deliveryStatus: 'succeeded', occurredAt: new Date(1200).toISOString(),
      projectId: 'project', featureId: 'feature', runId: 'run',
      source: { kind: 'state_event', streamId: 'stream', eventId: 'closeout', sequence: 3 } });
    if (!p.ok) throw Error(p.code);
    observer.observe(p.event);
    expect(names).toEqual(['shiploop.closeout']);
  });
});
