import { expect, it } from 'vitest';
import { projectNotificationProgress } from '../../../packages/core/src/application/execution-progress-operation-facts.ts';

const context = Object.freeze({
  projectId: 'project', featureId: 'feature', taskId: 'task', runId: 'run',
  attemptId: 'attempt', batchId: 'batch',
});

it('[case:delivered-freezes-notification-identities] 只有持久成功回执生成 delivered，并冻结源事件、渠道、尝试和 claim 代次', () => {
  const fact = {
    result_id: 'result-1', result_sequence: 17, delivery_id: 'delivery-1', event_id: 'source-event-1',
    channel_id: 'local-results', claim_generation: 3, attempt: 2, outcome: 'succeeded',
    occurred_at: 2_000, receipt: '{}', delivery_status: 'delivered',
  };
  const first = projectNotificationProgress(fact, context, 'root')!;
  expect(first).toMatchObject({
    node: 'notification.delivered', status: 'succeeded', confirmation: 'delivery_confirmed',
    source: {
      kind: 'notification_delivery', streamId: 'root', operationId: 'delivery-1', eventId: 'source-event-1',
      channelId: 'local-results', attempt: 2, claimGeneration: 3, sequence: 17,
    },
  });
  expect(projectNotificationProgress({ ...fact }, context, 'root')!.eventId).toBe(first.eventId);
  expect(projectNotificationProgress({ ...fact, event_id: 'source-event-2' }, context, 'root')!.eventId).not.toBe(first.eventId);
  expect(projectNotificationProgress({ ...fact, attempt: 3, claim_generation: 4, result_sequence: 18 }, context, 'root')!.eventId).not.toBe(first.eventId);
});

it('[case:notification-result-boundaries] 入队、空回执、重试和耗尽都不能伪造 delivered，失败原因只输出受控错误码', () => {
  const base = {
    result_id: 'result-2', result_sequence: 18, delivery_id: 'delivery-2', event_id: 'source-event-2',
    channel_id: 'local-results', claim_generation: 1, attempt: 1, occurred_at: 3_000,
  };
  expect(projectNotificationProgress({ ...base, outcome: 'succeeded', receipt: null, delivery_status: 'delivered' }, context, 'root')).toMatchObject({
    node: 'notification.delivery.finished', status: 'unknown', nextAction: 'inspect_delivery',
  });
  expect(projectNotificationProgress({ ...base, outcome: 'failed', receipt: null, failure_reason: 'channel down PRIVATE_URL', delivery_status: 'retry_scheduled' }, context, 'root')).toMatchObject({
    node: 'notification.delivery.finished', status: 'failed', nextAction: 'request_retry', errorCode: 'notification_delivery_failed',
  });
  const exhausted = projectNotificationProgress({ ...base, outcome: 'failed', receipt: null, failure_reason: 'send_timeout', delivery_status: 'exhausted', attempt: 4 }, context, 'root')!;
  expect(exhausted).toMatchObject({ node: 'notification.delivery.finished', status: 'failed', nextAction: 'inspect_delivery', errorCode: 'send_timeout' });
  expect(JSON.stringify(exhausted)).not.toContain('PRIVATE_URL');
  expect(projectNotificationProgress({ ...base, outcome: 'pending', receipt: null }, context, 'root')).toBeUndefined();
});
