import { describe, expect, it } from 'vitest';
import { projectVerificationProgress } from '../../../packages/core/src/application/execution-progress-operation-facts.ts';
import { runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';

const context = { projectId: 'p', featureId: 'f', runId: 'r', batchId: 'execution-batch', taskId: 't', attemptId: 'a' };
const fact = { id: 'verification-1', revision: 2, status: 'passed', started_at: 1000, ended_at: 2000,
  operation: 'FeatureVerification.full', execution_version: 1 };

describe('verification progress boundaries', () => {
  it('marks Feature scope and replays an old completed batch without claiming a new start', () => {
    const events = projectVerificationProgress(fact, context, 'stream', { historical: true });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ node: 'verification.finished', verificationScope: 'feature',
      observationOrigin: 'recovered', status: 'succeeded', durationMs: 1000, runId: 'r', attemptId: 'a',
      source: { operationId: 'verification-1' } });
    expect(runObservationLogFields(events[0]!)).toMatchObject({ verificationScope: 'feature', observationOrigin: 'recovered', operationId: fact.id });
  });

  it.each(['TaskVerification.recovery', 'TaskVerification.settledRecovery'])('reports the Task scope for %s', operation => {
    const events = projectVerificationProgress({ ...fact, operation }, context, 'stream', { historical: true });
    expect(events[0]).toMatchObject({ verificationScope: 'task', observationOrigin: 'recovered' });
  });

  it('reports a persisted timeout distinctly from an ordinary failed check', () => {
    const [finished] = projectVerificationProgress({ ...fact, status: 'error', timed_out: true }, context, 'stream', { historical: true });
    expect(finished).toMatchObject({ status: 'failed', errorCode: 'verification_timeout', nextAction: 'inspect_failure' });
  });

  it.each([
    [{ ...fact, status: 'error', timed_out_count: 1 }, { status: 'failed', errorCode: 'verification_timeout', nextAction: 'inspect_failure' }],
    [{ ...fact, status: 'inconclusive', reason_code: 'cancelled', check_count: 1 }, { status: 'cancelled', errorCode: 'verification_cancelled', nextAction: 'request_resume' }],
    [{ ...fact, status: 'inconclusive', check_count: 0 }, { status: 'pending_reconciliation', errorCode: 'verification_empty', nextAction: 'review_configuration' }],
    [{ ...fact, status: 'passed', check_count: 1, approval_waiting: true }, { status: 'waiting_manual', nextAction: 'review_approval' }],
  ])('maps durable verification outcome %#', (input, expected) => {
    const [finished] = projectVerificationProgress(input, context, 'stream', { historical: true });
    expect(finished).toMatchObject(expected);
  });

  it('keeps live start and terminal events tied to the same batch and original times', () => {
    const events = projectVerificationProgress({ ...fact, operation: 'TaskVerification.local' }, context, 'stream');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ node: 'verification.started', verificationScope: 'task', observationOrigin: 'live',
      occurredAt: '1970-01-01T00:00:01.000Z', source: { operationId: fact.id, sequence: 1 } });
    expect(events[1]).toMatchObject({ node: 'verification.finished', verificationScope: 'task',
      occurredAt: '1970-01-01T00:00:02.000Z', source: { operationId: fact.id, sequence: 2 } });
    expect(projectVerificationProgress({ ...fact, started_at: null }, context, 'stream').map(event => event.node)).toEqual(['verification.finished']);
    expect(projectVerificationProgress(fact, context, 'stream')[1]?.eventId).toBe(projectVerificationProgress(fact, context, 'stream', { historical: true })[0]?.eventId);
  });
});
