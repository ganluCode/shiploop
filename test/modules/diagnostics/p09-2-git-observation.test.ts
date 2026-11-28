import { expect, it } from 'vitest';
import { projectCommittedProgressEvent } from '../../../packages/core/src/application/execution-progress-projection.ts';
import { runObservationLogFields } from '../../../packages/core/src/application/run-observation.ts';

const context = Object.freeze({ projectId: 'project', featureId: 'feature', taskId: 'task', runId: 'run',
  attemptId: 'attempt', batchId: 'batch' });
const event = Object.freeze({ id: 'event', sequence: 11, aggregate_revision: 3, event_type: 'git.operation.settled',
  aggregate_type: 'git_operation', aggregate_id: 'commit-op', occurred_at: 2_000 });

it('[case:commit-outcomes] keeps commit no_change, failed and reconcile_required distinct while retaining identity', () => {
  const noChange = projectCommittedProgressEvent(event, { status: 'no_change' }, context, 'root', {
    id: 'commit-op', revision: 3, operation_type: 'task_commit', status: 'no_change', actual_commit: 'a'.repeat(40), duration_ms: 12,
  })!;
  expect(noChange).toMatchObject({ node: 'git.commit.completed', status: 'succeeded', deliveryOutcome: 'no_change',
    commitSha: 'a'.repeat(40), runId: 'run', attemptId: 'attempt', durationMs: 12 });
  const failed = projectCommittedProgressEvent(event, { status: 'failed', errorCode: 'git_rejected' }, context, 'root', {
    id: 'commit-op', revision: 3, operation_type: 'task_commit', actual_commit: 'b'.repeat(40), duration_ms: null,
  })!;
  expect(failed).toMatchObject({ status: 'failed', deliveryOutcome: 'failed', commitSha: 'b'.repeat(40), errorCode: 'git_rejected' });
  const unknown = projectCommittedProgressEvent(event, { status: 'unknown' }, context, 'root', {
    id: 'commit-op', revision: 3, operation_type: 'task_commit', actual_commit: null, duration_ms: null,
  })!;
  expect(unknown).toMatchObject({ status: 'pending_reconciliation', deliveryOutcome: 'reconcile_required', nextAction: 'reconcile' });
  expect(projectCommittedProgressEvent(event, { status: 'unknown' }, context, 'root', {
    id: 'commit-op', revision: 3, operation_type: 'task_commit', actual_commit: null, duration_ms: null,
  })!.eventId).toBe(unknown.eventId);
});

it('[case:pending-commit] an intent without a settlement stays pending and never invents a commit or elapsed time', () => {
  const observation = projectCommittedProgressEvent({ ...event, event_type: 'git.operation.registered', aggregate_revision: 1 },
    { operationId: 'commit-op' }, context, 'root', { id: 'commit-op', revision: 1, operation_type: 'task_commit', status: 'pending' })!;
  expect(observation).toMatchObject({ status: 'pending_reconciliation', deliveryOutcome: 'reconcile_required', nextAction: 'reconcile' });
  expect(observation).not.toHaveProperty('commitSha'); expect(observation).not.toHaveProperty('durationMs');
});

it('[case:commit-redaction] keeps only safe identifiers when Git facts include private material', () => {
  const observation = projectCommittedProgressEvent(event, { status: 'failed', errorCode: 'git_rejected',
    errorText: 'fatal private credentials', remote: 'https://token@example.invalid', diff: 'PRIVATE_SOURCE' }, context, 'root', {
    id: 'commit-op', revision: 3, operation_type: 'task_commit', status: 'failed', actual_commit: 'a'.repeat(40), duration_ms: 12,
  })!;
  const text = JSON.stringify([observation, runObservationLogFields(observation)]);
  expect(text).toContain('git_rejected');
  expect(text).not.toContain('fatal private');
  expect(text).not.toContain('https://token');
  expect(text).not.toContain('PRIVATE_SOURCE');
});
