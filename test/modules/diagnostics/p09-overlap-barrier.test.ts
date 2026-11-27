import { expect, it } from 'vitest';
import { createOverlapBarrier } from '../../helpers/p09-1/overlap-barrier.ts';

it('holds both distinct participants until the observer releases them', async () => {
  const barrier = createOverlapBarrier(['run-a', 'run-b'], 1000);
  const released: string[] = [];
  try {
    const a = barrier.arrive('run-a').then(() => released.push('run-a'));
    const b = barrier.arrive('run-b').then(() => released.push('run-b'));
    await barrier.waitReady();
    expect(released).toEqual([]);
    barrier.release();
    await Promise.all([a, b]);
    expect(released.sort()).toEqual(['run-a', 'run-b']);
  } finally { barrier.dispose(); }
});

it('rejects duplicate identities and incomplete or timed out barriers', async () => {
  expect(() => createOverlapBarrier(['run-a', 'run-a'], 100)).toThrow();
  const barrier = createOverlapBarrier(['run-a', 'run-b'], 20);
  try {
    const waiting = expect(barrier.arrive('run-a')).rejects.toThrow('timeout');
    await expect(barrier.arrive('run-a')).rejects.toThrow('duplicate');
    expect(() => barrier.release()).toThrow('not_ready');
    const timeout = barrier.waitReady();
    await expect(timeout).rejects.toThrow('timeout');
    await waiting;
  } finally { barrier.dispose(); }
});
