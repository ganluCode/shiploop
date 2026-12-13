import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createCommandService } from '../../../packages/core/src/application/command-service.ts';
import { createPlanningStartService } from '../../../packages/core/src/application/planning-start.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createSqliteAttemptDispatchAccess } from '../../../packages/core/src/adapters/sqlite/attempt-dispatch.ts';
import { createRepositoryInspector } from '../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { openSlotFixture, SLOT_NOW } from '../../helpers/p04-9/slot-fixture.ts';
import { BUDGET } from '../../helpers/p03-3/budget-fixture.ts';

for (const plannerFirst of [false, true]) {
  it(`shares capacity across real coding and planning Runs (${plannerFirst ? 'Planner' : 'coding'} first)`, async () => {
    const f = await openSlotFixture();
    const session = f.box.session;
    try {
      const settings = (capacity: number) => ({ schemaVersion: 2,
        strategies: { defaultStrategy: { runtime: 'pi', provider: 'anthropic', model: 'claude-sonnet' },
          purposeStrategies: { planner: { runtime: 'pi', provider: 'anthropic', model: 'claude-sonnet' } } },
        policies: { executionLimits: { maxConcurrentWorks: capacity } },
      });
      const updated = await f.box.submit('settings.global.update', settings(2),
        { scope: { kind: 'global' }, expectedRevision: 1 });
      expect(updated.status).toBe('completed');
      const imported = await f.box.submit('feature.plan.import', { phaseId: 'phase-1', plan: {
        schemaVersion: 1, feature: { title: 'Independent Planner', description: null, labels: [], sourceRefs: [] },
        tasks: [{ id: 'planner-draft', title: 'Draft', acceptance: { criteria: ['plan'] }, dependsOn: [] }],
      } }, { scope: f.box.scope, expectedRevision: 1 });
      if (imported.status !== 'completed') throw Error(JSON.stringify(imported));
      const feature = (imported.result as { feature: { id: string; revision: number } }).feature;
      const commands = createCommandService({ atomicStore: createSqliteAtomicCommandStore(session, { nowUtcMs: () => SLOT_NOW }),
        repositoryInspector: createRepositoryInspector(), planningStart: createPlanningStartService({ nowMs: () => SLOT_NOW }),
        capabilityCatalog: createStaticRuntimeCapabilityCatalog([
          { runtimeId: 'pi', providers: [{ providerId: 'anthropic', models: ['claude-sonnet'] }] },
        ]), nowUtcMs: () => SLOT_NOW });
      const accepted = await commands.submit(f.box.owner, { schemaVersion: 5, commandId: randomUUID(),
        issuedAt: new Date(SLOT_NOW).toISOString(), operation: 'planning.start', scope: f.box.scope,
        expectedRevision: feature.revision, payload: { schemaVersion: 1, projectId: f.projectId,
          phaseId: 'phase-1', featureId: feature.id, requirementRefs: [], constraints: [], acceptance: { criteria: ['plan'] },
          strategy: { approvalMode: 'manual', taskLimit: null },
          budget: { ...BUDGET, batch: { ...BUDGET.batch, maxRuns: 1, maxNoProgressRuns: 1 } } } });
      if (accepted.status !== 'accepted' || !('runId' in accepted)) throw Error(JSON.stringify(accepted));
      const dispatch = createSqliteAttemptDispatchAccess(session, { nowUtcMs: () => SLOT_NOW });
      // Admission boundary only: no Attempt or Runtime is created by this test.
      const attempt = (run: { runId: string; featureId: string }, planning: boolean, owner: string) => ({
        id: randomUUID(), projectId: f.projectId, ...run, owner, hostInstanceId: owner.replace('owner', 'host'),
        leaseUntilUtcMs: SLOT_NOW + 10000, inputSnapshot: planning ? { purpose: 'planning' } : {},
      });
      const planning = attempt({ runId: accepted.runId, featureId: feature.id }, true, 'owner-plan');
      const coding = attempt(f.runA, false, 'owner-a');
      const peer = attempt(f.runB, false, 'owner-b');
      for (const input of plannerFirst ? [planning, coding] : [coding, planning]) {
        session.transactWrite('test.shared-admission', () => dispatch.acquireInTransaction(input));
      }
      expect(f.slotRows().filter(row => row.state === 'held')).toHaveLength(2);
      expect(() => session.transactWrite('test.shared-overflow', () => dispatch.acquireInTransaction(peer)))
        .toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'execution_slot_unavailable' }) }));
      expect(f.slotRows()).toHaveLength(2);
      expect((await f.box.submit('settings.global.update', settings(1),
        { scope: { kind: 'global' }, expectedRevision: 2 })).status).toBe('completed');
      for (const input of [coding, planning]) {
        session.transactWrite('test.existing-owner-after-capacity-drop', () => dispatch.acquireInTransaction(input));
      }
      expect(() => session.transactWrite('test.reduced-capacity', () => dispatch.acquireInTransaction(peer)))
        .toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'execution_slot_unavailable' }) }));
      expect((await f.box.submit('settings.global.update', settings(3),
        { scope: { kind: 'global' }, expectedRevision: 3 })).status).toBe('completed');
      session.transactWrite('test.increased-capacity', () => dispatch.acquireInTransaction(peer));
      expect(f.slotRows().filter(row => row.state === 'held')).toHaveLength(3);
      expect(f.counts().attempts).toBe(0);
    } finally { f.close(); }
  });
}
