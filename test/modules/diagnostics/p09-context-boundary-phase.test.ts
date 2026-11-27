import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createExecutionDebug } from '../../../packages/core/src/adapters/fs/execution-debug.ts';
import { debugEvent } from '../../../packages/core/src/application/execution-debug.ts';
import { createOverlapBarrier } from '../../helpers/p09-1/overlap-barrier.ts';

// This covers the logging context boundary only; run/task identities here are synthetic.
it('keeps two overlapping logging contexts separate across a ready/release barrier', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p09-context-'));
  const debug = createExecutionDebug({ dataRoot: root });
  const barrier = createOverlapBarrier(['run-a', 'run-b'], 5000);
  const identities = [{ runId: 'run-a', taskId: 'task-a' }, { runId: 'run-b', taskId: 'task-b' }];
  let pending: Promise<void>[] = [];
  try {
    await debug.configure({ enabled: true });
    pending = identities.map(identity => debug.run({ batchId: 'batch-a', ...identity }, async () => {
      debugEvent('context.ready');
      await barrier.arrive(identity.runId);
      debugEvent('context.released');
    }));
    for (const operation of pending) void operation.catch(() => {});
    await barrier.waitReady();
    await debug.flush();
    const before = await debug.read({ batchId: 'batch-a' });
    expect(before.records.map(r => r.event)).toEqual(['context.ready', 'context.ready']);
    barrier.release();
    await Promise.all(pending);
    await debug.flush();
    const records = (await debug.read({ batchId: 'batch-a' })).records;
    expect(records).toHaveLength(4);
    for (const identity of identities) {
      expect(records.filter(r => r.runId === identity.runId).map(r => [r.taskId, r.event])).toEqual([
        [identity.taskId, 'context.ready'], [identity.taskId, 'context.released'],
      ]);
    }
  } finally {
    barrier.dispose();
    await Promise.allSettled(pending);
    try { await debug.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
}, 15000);
