import { expect, it } from 'vitest';
import { projectCommittedProgressEvent } from '../../../packages/core/src/application/execution-progress-projection.ts';

it('does not treat a business finalization event as proof that the closeout ledger completed', () => {
  const event = { id: 'event-1', sequence: 1, event_type: 'feature.finalized', aggregate_type: 'feature', aggregate_id: 'feature-1', occurred_at: 3000 };
  const context = { projectId: 'project-1', featureId: 'feature-1', runId: 'run-1' };
  expect(projectCommittedProgressEvent(event, { outcome: 'completed', deliveryStatus: 'succeeded', runId: 'run-1' }, context, 'stream-1')).toBeUndefined();
  expect(projectCommittedProgressEvent({ ...event, event_type: 'feature.finalization_blocked' },
    { outcome: 'partial', deliveryStatus: 'pending', runId: 'run-1' }, context, 'stream-1')).toBeUndefined();
});
