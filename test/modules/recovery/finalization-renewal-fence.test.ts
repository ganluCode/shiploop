import { expect, it } from 'vitest';
import { openBudgetFixture, NOW } from '../../helpers/p03-3/budget-fixture.ts';
import { createSqliteFeatureResourceAccess } from '../../../packages/core/src/adapters/sqlite/feature-resources.ts';
import { createSqliteExecutionResumeFactsReader } from '../../../packages/core/src/adapters/sqlite/execution-resume.ts';

it('keeps finalization authority stable across renewal but detects expiry, ownership and manual holds', async () => {
  const f = await openBudgetFixture();
  try {
    const ids = await f.start();
    let now = NOW;
    const access = createSqliteFeatureResourceAccess(f.session, { nowUtcMs: () => now });
    const reader = createSqliteExecutionResumeFactsReader(f.session, { nowUtcMs: () => now });
    const owner = { ownerId: 'finalization-test', ownerVersion: 1 };
    f.session.transactWrite('test.acquire', () => access.acquireInTransaction({
      resourceSet: { projectId: f.projectId, resources: [{ kind: 'planning_exclusive', key: `project:${f.projectId}:planning` }] },
      owner, leaseUntilUtcMs: NOW + 60_000,
    }));
    const fence = () => reader.readFinalizationFence!(f.projectId, ids.runId);
    const original = fence();
    now += 15_000;
    f.session.transactWrite('test.renew', () => access.renewOwnerInTransaction(f.projectId, owner, now + 60_000));
    expect(fence()).toBe(original);
    now += 60_001;
    expect(fence()).not.toBe(original);
    now = NOW + 15_000;
    expect(fence()).toBe(original);
    f.session.transactWrite('test.owner', () => {
      access.releaseOwnerAfterStopInTransaction(f.projectId, owner);
      access.acquireInTransaction({
        resourceSet: { projectId: f.projectId, resources: [{ kind: 'planning_exclusive', key: `project:${f.projectId}:planning` }] },
        owner: { ...owner, ownerVersion: 2 }, leaseUntilUtcMs: now + 60_000,
      });
    });
    expect(fence()).not.toBe(original);
    const reacquired = fence();
    f.session.transactWrite('test.hold', () => f.session.database.prepare(
      'UPDATE tasks SET manual_block=1 WHERE feature_id=?').run(f.featureId));
    expect(fence()).not.toBe(reacquired);
  } finally { f.close(); }
});
