import { describe, expect, it } from 'vitest';
import { createProgressEmitter } from '../../../../packages/core/src/application/execution-progress-emitter.ts';
import { projectRunObservation } from '../../../../packages/core/src/application/run-observation.ts';

describe('F-010 progress observation correlation', () => {
  it('does not attach a different concurrent run observation to a summary', () => {
    const projected = projectRunObservation({ schemaVersion: 1, node: 'session.started', occurredAt: '2026-01-01T00:00:00.000Z',
      status: 'running', projectId: 'project', featureId: 'feature-b', runId: 'run-b', attemptId: 'attempt-b', sessionId: 'session-b',
      source: { kind: 'state_event', streamId: 'stream', eventId: 'event-b', sequence: 1 } });
    expect(projected.ok).toBe(true);
    if (!projected.ok) throw new Error('invalid fixture');
    const calls: unknown[][] = [];
    const lines: string[] = [];
    const logger = { log: (...args: unknown[]) => { calls.push(args); }, child() { return this; } };
    const emit = createProgressEmitter({ logger,
      append: (_batch, line) => lines.push(line) });
    emit({ at: Date.parse('2026-01-01T00:00:00.000Z'), node: 'Session started', detail: 'status=running', identity: 'feature-a',
      batchId: 'batch', projectId: 'project', featureId: 'feature-a', runId: 'run-a', observation: projected.event });
    expect(JSON.stringify(calls)).not.toContain('run-b');
    expect(JSON.stringify(calls)).not.toContain('attempt-b');
    expect(lines.join()).not.toContain('run-b');
  });
  it('keeps matching correlation and contains optional sink failures', () => {
    const projected = projectRunObservation({ schemaVersion: 1, node: 'session.started', occurredAt: '2026-01-01T00:00:00.000Z',
      status: 'running', projectId: 'project', featureId: 'feature-a', runId: 'run-a', attemptId: 'attempt-a', sessionId: 'session-a',
      source: { kind: 'state_event', streamId: 'stream', eventId: 'event-a', sequence: 1 } });
    if (!projected.ok) throw new Error('invalid fixture');
    const calls: unknown[][] = [];
    let errors = 0;
    const logger = { log: (...args: unknown[]) => { calls.push(args); }, child() { return this; } };
    const emit = createProgressEmitter({ logger, append: () => { throw new Error('sink failed'); }, onError: () => { errors++; } });
    expect(() => emit({ at: Date.parse('2026-01-01T00:00:00.000Z'), node: 'Session started', detail: 'status=running', identity: 'feature-a',
      batchId: 'batch', projectId: 'project', featureId: 'feature-a', runId: 'run-a', observation: projected.event })).not.toThrow();
    expect(JSON.stringify(calls)).toContain('attempt-a');
    expect(JSON.stringify(calls)).toContain(projected.event.eventId);
    expect(errors).toBe(1);
  });
});
