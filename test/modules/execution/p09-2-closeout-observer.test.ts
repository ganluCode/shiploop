import { expect, it, vi } from 'vitest';
import { createFeatureCloseoutCoordinator, type FeatureCloseoutConsumers } from '../../../packages/core/src/application/feature-closeout.ts';
import { FeatureCloseoutDeliveryError } from '../../../packages/core/src/ports/feature-closeout.ts';
import type { FeatureCloseoutKey, FeatureCloseoutRecord, FeatureCloseoutStore } from '../../../packages/core/src/ports/feature-closeout.ts';

function fixture(result: 'completed' | 'blocked' | 'reconcile_required' = 'completed') {
  const key: FeatureCloseoutKey = { projectId: 'project', runId: 'run', featureId: 'feature', inputDigest: 'a'.repeat(64) };
  let row: FeatureCloseoutRecord | undefined;
  const store: FeatureCloseoutStore = {
    admit: (value, owner, maxRepairs) => row ??= { ...value, stage: 'pending', revision: 1, owner, repairCount: 0, maxRepairs, evidenceRef: null, reason: null },
    read: () => row ?? null,
    transition: (current, change) => row = { ...current, ...change, revision: current.revision + 1, reason: change.reason ?? null },
  };
  const consumers: FeatureCloseoutConsumers = {
    authorize: vi.fn(async () => ({ allowed: true, reason: 'approved' })),
    verify: vi.fn(async () => ({ passed: true, reason: 'passed', evidenceRef: 'verification' })),
    repair: vi.fn(async () => ({ stopped: true, repaired: true })),
    complete: vi.fn(async () => result),
  };
  return { key, store, consumers };
}

it.each(['completed', 'blocked', 'reconcile_required'] as const)('observes the persisted %s outcome and replays without executing delivery again', async stage => {
  const f = fixture(stage);
  const observed = vi.fn();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', onResult: observed });
  const first = await service.execute(f.key);
  const replay = await service.execute(f.key);
  expect(first).toEqual(replay);
  expect(first).toMatchObject({ ...f.key, stage, evidenceRef: 'verification' });
  expect(observed).toHaveBeenCalledWith(first);
  expect(f.consumers.verify).toHaveBeenCalledTimes(1);
  expect(f.consumers.complete).toHaveBeenCalledTimes(1);
  expect(f.consumers.repair).not.toHaveBeenCalled();
});

it('preserves a failed verification as a distinct persisted outcome', async () => {
  const f = fixture();
  f.consumers.verify = vi.fn(async () => ({ passed: false, reason: 'checks_failed', evidenceRef: 'verification-failed' }));
  const observed = vi.fn();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', onResult: observed });
  const result = await service.execute(f.key);
  expect(result).toMatchObject({ stage: 'failed', reason: 'verification_failed', evidenceRef: 'verification-failed' });
  expect(observed).toHaveBeenCalledWith(result);
  expect(f.consumers.complete).not.toHaveBeenCalled();
});

it('retains the final-stage retry reason and reuses verified evidence after authorized resume', async () => {
  const f = fixture();
  f.consumers.complete = vi.fn().mockRejectedValueOnce(new FeatureCloseoutDeliveryError('auto_push_retry_required'))
    .mockResolvedValueOnce('completed');
  const observed = vi.fn();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', onResult: observed });
  const blocked = await service.execute(f.key);
  expect(blocked).toMatchObject({ stage: 'blocked', reason: 'auto_push_retry_required', evidenceRef: 'verification' });
  // Model the existing authorized resume, not a new Runtime or verification.
  f.store.transition(blocked, { stage: 'verified' });
  const result = await service.execute(f.key);
  expect(result.stage).toBe('completed');
  expect(f.consumers.verify).toHaveBeenCalledTimes(1);
  expect(f.consumers.complete).toHaveBeenCalledTimes(2);
  expect(observed).toHaveBeenNthCalledWith(1, blocked);
  expect(observed).toHaveBeenNthCalledWith(2, result);
});

it('does not alter a persisted result when the observer rejects', async () => {
  const f = fixture();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', onResult: async () => { throw Error('sink unavailable'); } });
  expect(await service.execute(f.key)).toMatchObject({ stage: 'completed', evidenceRef: 'verification' });
  expect(f.store.read(f.key.projectId, f.key.runId)?.stage).toBe('completed');
});

it('does not let an observer mutate the result returned to the caller', async () => {
  const f = fixture();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', onResult: record => {
    try { (record as { stage: string }).stage = 'failed'; } catch { /* frozen */ }
  } });
  expect(await service.execute(f.key)).toMatchObject({ stage: 'completed' });
});

it('does not wait for an observer that never resolves', async () => {
  const f = fixture();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', onResult: () => new Promise<void>(() => {}) });
  expect(await service.execute(f.key)).toMatchObject({ stage: 'completed' });
});

it('does not observe an in-progress lease owned by another executor', async () => {
  const f = fixture();
  const row = f.store.admit(f.key, 'other', 0);
  f.store.transition(row, { stage: 'verifying' });
  const observed = vi.fn();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', onResult: observed });
  expect((await service.execute(f.key)).stage).toBe('verifying');
  expect(observed).not.toHaveBeenCalled();
  expect(f.consumers.verify).not.toHaveBeenCalled();
});
