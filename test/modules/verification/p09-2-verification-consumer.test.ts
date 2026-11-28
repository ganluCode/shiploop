import { expect, it, vi } from 'vitest';
import { createWorkTaskVerificationConsumer } from '../../../packages/core/src/application/work-task-verification.ts';
import type { AttemptRecord } from '../../../packages/core/src/ports/attempt-store.ts';

it('coalesces the same Attempt while keeping distinct project/Attempt tuples separate', async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async () => { await barrier; });
  const consumer = createWorkTaskVerificationConsumer({
    read: (projectId, attemptId) => ({ projectId, id: attemptId, status: 'verifying' } as AttemptRecord), execute,
  });
  const first = consumer.execute('p:a', 'b');
  expect(consumer.execute('p:a', 'b')).toBe(first);
  const other = consumer.execute('p', 'a:b');
  expect(other).not.toBe(first);
  await Promise.resolve();
  expect(execute).toHaveBeenCalledTimes(2);
  release();
  await Promise.all([first, other]);
});
