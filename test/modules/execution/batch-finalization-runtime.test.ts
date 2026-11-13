import { expect, it, vi } from 'vitest';
import { createBatchFinalizationRuntime } from '../../../packages/core/src/application/batch-finalization-runtime.ts';

it('coalesces scans and drains the current submission before quiescing', async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const submitted: string[] = [];
  const runtime = createBatchFinalizationRuntime({
    list: () => [{ projectId: 'p', batchId: 'one' }, { projectId: 'p', batchId: 'two' }],
    async submit(_project, batch) { submitted.push(batch); await gate; },
  });
  const scan = runtime.scan();
  expect(runtime.scan()).toBe(scan);
  await Promise.resolve();
  expect(submitted).toEqual(['one']);
  expect(runtime.enterQuiesce()).toEqual({ accepted: 1 });
  finish();
  expect(await runtime.awaitQuiesce(1000)).toEqual({ confirmed: true, pending: [] });
  expect(submitted).toEqual(['one']);
  await runtime.scan();
  expect(submitted).toEqual(['one']);
  runtime.close();
});

it('a failed submission does not suppress an independent Batch', async () => {
  const submitted: string[] = [];
  const runtime = createBatchFinalizationRuntime({
    list: () => [{ projectId: 'p', batchId: 'one' }, { projectId: 'p', batchId: 'two' }],
    async submit(_project, batch) { submitted.push(batch); if (batch === 'one') throw new Error('blocked'); },
  });
  await runtime.scan();
  expect(submitted).toEqual(['one', 'two']);
  runtime.close();
});

it('rescans promptly when a second Batch finishes during an active scan', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let scans = 0;
  const submitted: string[] = [];
  const runtime = createBatchFinalizationRuntime({
    list: () => [{ projectId: 'p', batchId: ++scans === 1 ? 'one' : 'two' }],
    async submit(_project, batch) { submitted.push(batch); if (batch === 'one') await gate; },
  });
  try {
    runtime.start();
    await Promise.resolve();
    expect(submitted).toEqual(['one']);
    runtime.wake();
    finish();
    await runtime.scan();
    await vi.advanceTimersByTimeAsync(1);
    expect(submitted).toEqual(['one','two']);
  } finally {
    finish();
    runtime.enterQuiesce();
    await runtime.awaitQuiesce(1000);
    runtime.close();
    vi.useRealTimers();
  }
});
