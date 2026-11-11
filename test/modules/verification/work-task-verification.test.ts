import { describe, it, expect, vi } from 'vitest';
import { createWorkTaskVerificationConsumer } from '../../../packages/core/src/application/work-task-verification.ts';
import type { AttemptRecord } from '../../../packages/core/src/ports/attempt-store.ts';
import { selectFrozenTaskChecks } from '../../../packages/core/src/adapters/work-task-verification.ts';

describe('production Task verification consumer', () => {
  it('fails before model launch when the project has no local verification policy', () => {
    expect(() => selectFrozenTaskChecks(undefined)).toThrow(expect.objectContaining({
      details: { reason: 'task_check_policy_missing' },
    }));
  });

  it('does not select project-wide checks for a Task', () => {
    const check = { kind: 'command', argv: ['/usr/bin/true'], cwdRef: null,
      environmentRef: null, timeout: 1000, required: true, requirementRefs: [] };
    const selected = selectFrozenTaskChecks({ fullFallback: { checkRefs: ['local', 'full'] }, checkDefinitions: [
      { ...check, checkKey: 'local', scope: 'task' },
      { ...check, checkKey: 'full', scope: 'project' },
    ] });
    expect(selected.map(entry => entry.checkKey)).toEqual(['local']);
  });
  it('coalesces duplicate completion notifications and does not replay terminal Attempts', async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let status = 'verifying';
    const execute = vi.fn(async () => { await barrier; status = 'succeeded'; });
    const consumer = createWorkTaskVerificationConsumer({
      read: () => ({ projectId: 'p', id: 'a', status } as AttemptRecord), execute,
    });
    const first = consumer.execute('p', 'a');
    const second = consumer.execute('p', 'a');
    expect(second).toBe(first);
    release();
    await first;
    await consumer.execute('p', 'a');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects cross-project identities without executing checks', async () => {
    const execute = vi.fn();
    const consumer = createWorkTaskVerificationConsumer({
      read: () => ({ projectId: 'other', id: 'a', status: 'verifying' } as AttemptRecord), execute,
    });
    await expect(consumer.execute('p', 'a')).rejects.toMatchObject({ kind: 'ownership' });
    expect(execute).not.toHaveBeenCalled();
  });
});
