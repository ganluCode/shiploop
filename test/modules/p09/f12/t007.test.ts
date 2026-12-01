import { expect, it, vi } from 'vitest';
import { createFeatureCloseoutCoordinator, type FeatureCloseoutConsumers } from '../../../../packages/core/src/application/feature-closeout.ts';
import type { FeatureCloseoutKey, FeatureCloseoutRecord, FeatureCloseoutStore } from '../../../../packages/core/src/ports/feature-closeout.ts';
import { mergeEffectiveSettings } from '../../../../packages/core/src/application/effective-settings.ts';
import { resolveFeatureAutoFixPolicy } from '../../../../packages/core/src/application/feature-auto-fix-policy.ts';

function fixture() {
  const key: FeatureCloseoutKey = { projectId: 'project', featureId: 'feature', runId: 'run', inputDigest: 'a'.repeat(64) };
  let row: FeatureCloseoutRecord | undefined;
  const store: FeatureCloseoutStore = {
    admit: (value, owner, maxRepairs) => row ??= { ...value, owner, maxRepairs, stage: 'pending', revision: 0, repairCount: 0, evidenceRef: null, reason: null },
    read: () => row ?? null,
    transition: (current, change) => row = { ...current, ...change, revision: current.revision + 1,
      repairCount: current.repairCount + (change.stage === 'repairing' ? 1 : 0), reason: change.reason ?? null },
  };
  const consumers: FeatureCloseoutConsumers = {
    authorize: vi.fn(async () => ({ allowed: true, reason: 'approved' })),
    verify: vi.fn(async () => ({ passed: true, evidenceRef: 'evidence', reason: 'verified' })),
    repair: vi.fn(async () => ({ stopped: true, repaired: true })),
    complete: vi.fn(async () => 'completed' as const),
  };
  return { key, store, consumers };
}

it.each(['pi', 'codex', 'claude'])('冻结所选 %s 修复策略，配置变更只影响后续解析', runtime => {
  const strategy = { runtime, provider: 'provider', model: 'model' };
  const settings = mergeEffectiveSettings({ project: { scopeRevision: 1, payload: { schemaVersion: 2,
    policies: { featureAutoFix: { enabled: true, maxRepairs: 2, strategy } } } } });
  const resolved = resolveFeatureAutoFixPolicy(settings);
  strategy.model = 'changed';
  expect(resolved).toMatchObject({ status: 'ready', maxRepairs: 2, strategy: { runtime, model: 'model' } });
});

it('检查通过时不调用修复，失败修复后重新检查并交付', async () => {
  const f = fixture();
  const service = createFeatureCloseoutCoordinator({ ...f, owner: 'owner', maxRepairs: 2 });
  expect((await service.execute(f.key)).stage).toBe('completed');
  expect(f.consumers.repair).not.toHaveBeenCalled();
  const g = fixture();
  g.consumers.verify = vi.fn().mockResolvedValueOnce({ passed: false, evidenceRef: 'failed-check', reason: 'execution_failed', repairable: true })
    .mockResolvedValueOnce({ passed: true, evidenceRef: 'new-check', reason: 'verified' });
  expect((await createFeatureCloseoutCoordinator({ ...g, owner: 'owner', maxRepairs: 2 }).execute(g.key)).stage).toBe('completed');
  expect(g.consumers.repair).toHaveBeenCalledTimes(1);
  expect(g.consumers.verify).toHaveBeenCalledTimes(2);
  expect(g.consumers.complete).toHaveBeenCalledWith(g.key, 'new-check');
});

it.each(['verification_evidence_invalid', 'evidence_incomplete', 'source_changed', 'approval_waiting', 'execution_error'])('不可修复的验证故障 %s 阻止修复和交付', async reason => {
  const f = fixture();
  f.consumers.verify = vi.fn(async () => ({ passed: false, evidenceRef: 'evidence', reason, repairable: false }));
  const result = await createFeatureCloseoutCoordinator({ ...f, owner: 'owner', maxRepairs: 2 }).execute(f.key);
  expect(result.stage).not.toBe('completed');
  expect(f.consumers.repair).not.toHaveBeenCalled();
  expect(f.consumers.complete).not.toHaveBeenCalled();
});

it('限制修复次数并在停止未知时保留现场', async () => {
  const f = fixture();
  f.consumers.verify = vi.fn(async () => ({ passed: false, evidenceRef: 'failed-check', reason: 'execution_failed', repairable: true }));
  expect((await createFeatureCloseoutCoordinator({ ...f, owner: 'owner', maxRepairs: 2 }).execute(f.key)).stage).toBe('failed');
  expect(f.consumers.repair).toHaveBeenCalledTimes(2);
  expect(f.consumers.verify).toHaveBeenCalledTimes(3);
  const g = fixture();
  g.consumers.verify = f.consumers.verify;
  g.consumers.repair = vi.fn(async () => ({ stopped: false, repaired: true }));
  expect((await createFeatureCloseoutCoordinator({ ...g, owner: 'owner', maxRepairs: 2 }).execute(g.key)).stage).toBe('reconcile_required');
  expect(g.consumers.complete).not.toHaveBeenCalled();
});
