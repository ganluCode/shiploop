import { describe, expect, it } from 'vitest';
import { createRunTraceObserver } from '../../../../packages/core/src/application/run-trace.js';
import { projectVerificationProgress } from '../../../../packages/core/src/application/execution-progress-operation-facts.js';
import { projectRunObservation } from '../../../../packages/core/src/application/run-observation.js';
import { createWorkTaskVerificationConsumer } from '../../../../packages/core/src/application/work-task-verification.js';
import type { AttemptRecord } from '../../../../packages/core/src/ports/attempt-store.js';
import type { RunTraceSink, RunTraceAttributes } from '../../../../packages/core/src/ports/run-trace.js';

function fixture() {
  const spans: { name: string; at: number; attrs: RunTraceAttributes; parent?: string; end?: number; result?: RunTraceAttributes }[] = [];
  const points: { name: string; attrs: RunTraceAttributes }[] = [];
  const sink: RunTraceSink = { start(input) {
    const span = { name: input.name, at: input.at, attrs: input.attributes, parent: input.parent?.spanId, end: undefined as number | undefined, result: undefined as RunTraceAttributes | undefined };
    spans.push(span);
    const id = spans.length.toString(16).padStart(16, '0');
    return { context: () => ({ traceId: '1'.repeat(32), spanId: id, sampled: true }), event(name, _at, attrs) { points.push({ name, attrs }); }, end(at, attrs) { span.end = at; span.result = attrs; } };
  } };
  const observer = createRunTraceObserver({ sink, nowUtcMs: () => 3000 });
  function event(node: 'run.started' | 'task.claimed') {
    const p = projectRunObservation({ schemaVersion: 1, node, status: node === 'run.started' ? 'running' : 'succeeded',
      occurredAt: new Date(1000).toISOString(), projectId: 'project', featureId: 'feature', runId: 'run',
      ...(node === 'task.claimed' ? { taskId: 'task', attemptId: 'attempt' } : { confirmation: 'execution_entered' }),
      source: { kind: 'state_event', streamId: 'stream', eventId: node, sequence: 1 } });
    if (!p.ok) throw Error(p.code); observer.observe(p.event);
  }
  event('run.started'); event('task.claimed');
  return { observer, spans, points };
}
const context = { projectId: 'project', featureId: 'feature', runId: 'run', taskId: 'task', attemptId: 'attempt' };
function facts(id: string, changes: Record<string, unknown> = {}) {
  return { id, revision: 2, status: 'passed', started_at: 1100, ended_at: 1200, operation: 'TaskVerification.local', ...changes };
}

describe('verification batch tracing', () => {
  it('uses the batch identity, the task attempt parent, and deduplicates repeated completion', () => {
    const f = fixture();
    const events = projectVerificationProgress(facts('batch'), context, 'stream');
    for (const e of [...events, ...events]) f.observer.observe(e);
    const spans = f.spans.filter(s => s.name === 'shiploop.verification');
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ at: 1100, end: 1200, parent: '0000000000000002', attrs: { verificationBatchId: 'batch', verificationScope: 'task' }, result: { status: 'succeeded', durationMs: 100 } });
    f.observer.close();
  });
  it('uses the Run for feature verification and keeps a recovered batch distinct from a new batch', () => {
    const f = fixture();
    for (const e of projectVerificationProgress(facts('old', { operation: 'FeatureVerification.full' }), context, 'stream', { historical: true })) f.observer.observe(e);
    for (const e of projectVerificationProgress(facts('new', { operation: 'FeatureVerification.full', approval_waiting: true }), context, 'stream')) f.observer.observe(e);
    const spans = f.spans.filter(s => s.name === 'shiploop.verification');
    expect(spans).toHaveLength(2);
    expect(spans.every(s => s.parent === '0000000000000001')).toBe(true);
    expect(spans[1].result).toMatchObject({ status: 'waiting_manual', nextAction: 'review_approval' });
    f.observer.close();
  });
  it('does not attach an incomplete Task identity to the Run', () => {
    const f = fixture();
    for (const e of projectVerificationProgress(facts('incomplete'), { projectId: 'project', featureId: 'feature', runId: 'run' }, 'stream')) f.observer.observe(e);
    const span = f.spans.find(s => s.name === 'shiploop.verification');
    expect(span?.parent).toBeUndefined();
    expect(span?.attrs).toMatchObject({ partial: true });
    f.observer.close();
  });
  it('retains a later approval wait without creating another batch span', () => {
    const f = fixture();
    for (const e of projectVerificationProgress(facts('gate'), context, 'stream')) f.observer.observe(e);
    const approval = projectRunObservation({ schemaVersion: 1, node: 'verification.finished', status: 'waiting_manual',
      occurredAt: new Date(1300).toISOString(), ...context, verificationScope: 'task', nextAction: 'review_approval',
      source: { kind: 'verification_batch', streamId: 'stream', operationId: 'gate', sequence: 3 } });
    if (!approval.ok) throw Error(approval.code);
    f.observer.observe(approval.event); f.observer.observe(approval.event);
    expect(f.spans.filter(s => s.name === 'shiploop.verification')).toHaveLength(1);
    expect(f.points).toEqual([{ name: 'verification.waiting_manual', attrs: { status: 'waiting_manual', verificationBatchId: 'gate', nextAction: 'review_approval' } }]);
    f.observer.close();
  });
  it.each([
    [{ status: 'failed' }, 'failed', 'verification_failed'],
    [{ status: 'error' }, 'failed', 'verification_error'],
    [{ status: 'failed', timed_out: true }, 'failed', 'verification_timeout'],
    [{ status: 'error', reason_code: 'cancelled' }, 'cancelled', 'verification_cancelled'],
    [{ status: 'error', check_count: 0 }, 'pending_reconciliation', 'verification_empty'],
    [{ status: 'error', reason_code: 'plan_not_ready' }, 'pending_reconciliation', 'verification_not_configured'],
  ])('projects controlled verification outcomes %#', (changes, status, errorCode) => {
    const f = fixture();
    for (const e of projectVerificationProgress(facts('outcome', changes), context, 'stream')) f.observer.observe(e);
    expect(f.spans.find(s => s.name === 'shiploop.verification')?.result).toMatchObject({ status, errorCode });
    f.observer.close();
  });
  it('marks a missing start as a point without inventing a duration', () => {
    const f = fixture();
    for (const e of projectVerificationProgress(facts('missing', { started_at: null }), context, 'stream')) f.observer.observe(e);
    const span = f.spans.find(s => s.name === 'shiploop.verification');
    expect(span).toMatchObject({ at: 1200, end: 1200, attrs: { point: true, partial: true } });
    expect(span?.result).not.toHaveProperty('durationMs');
    f.observer.close();
  });
  it('coalesces waiters and preserves results and budget despite sink failures', async () => {
    for (const failure of ['start', 'end', 'async'] as const) {
      const sink: RunTraceSink = { start() {
        if (failure === 'start') throw Error('sink');
        return { context: () => undefined, event() {}, end() { if (failure === 'end') throw Error('sink'); return Promise.reject(Error('sink')); } };
      } };
      const observer = createRunTraceObserver({ sink });
      let executions = 0, budget = 3, writes = 0, release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      const consumer = createWorkTaskVerificationConsumer({
        read: () => ({ projectId: 'project', id: 'attempt', status: 'verifying' } as AttemptRecord),
        execute: async () => {
          executions++;
          const events = projectVerificationProgress(facts('isolated'), context, 'stream');
          observer.observe(events[0]); await barrier; observer.observe(events[1]); writes++; budget--;
        },
      });
      const a = consumer.execute('project', 'attempt'), b = consumer.execute('project', 'attempt');
      expect(a).toBe(b); release(); await Promise.all([a, b]);
      await Promise.resolve(); await Promise.resolve();
      expect({ executions, budget, writes }).toEqual({ executions: 1, budget: 2, writes: 1 });
      expect(observer.diagnostics().failures).toBeGreaterThan(0); observer.close();
    }
  });
});
