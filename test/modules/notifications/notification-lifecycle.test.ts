import { describe, expect, it } from 'vitest';
import { classifyNotificationLifecycle } from '../../../packages/core/src/adapters/sqlite/notification-retry.ts';

describe('notification lifecycle classification', () => {
  it('separates automatic retry from terminal and manual outcomes', () => {
    expect(classifyNotificationLifecycle({ kind: 'run_paused' }, { retryAvailable: true, runStatus: 'paused', runReason: 'code_failure' })).toBe('automatic_retry');
    expect(classifyNotificationLifecycle({ kind: 'task_action_required' }, { runStatus: 'paused', runReason: 'approval_required' })).toBe('manual_action');
    expect(classifyNotificationLifecycle({ kind: 'run_ended', status: 'failed' }, { runStatus: 'failed' })).toBe('terminal_failure');
  });
});
