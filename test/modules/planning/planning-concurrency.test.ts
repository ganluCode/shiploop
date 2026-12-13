import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openF007Fixture, F007_STANDARD_STEPS, F007_NOW_BASE } from '../../helpers/planning/p05-1-f007-fixture.ts';

it('runs five independent Feature Planners across Batches and queues the sixth without consuming an Attempt', async () => {
  const f = await openF007Fixture({ prefix: 'planner-concurrency-', skipSeedWorkspace: true,
    executionLimits: { maxConcurrentWorks: 5 }, steps: F007_STANDARD_STEPS });
  const submit = async (operation: string, payload: unknown, expectedRevision?: number) => {
    const receipt = await f.core.commandService.submit(f.box.localOwner(), {
      schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(F007_NOW_BASE).toISOString(), operation,
      scope: { kind: 'project', projectId: f.projectId }, payload,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
    if (!['completed', 'accepted'].includes(receipt.status)) throw Error(JSON.stringify(receipt));
    return receipt;
  };
  try {
    const runs = [f.planningRunId];
    for (let index = 1; index <= 5; index++) {
      const phase = f.query('SELECT revision FROM phases WHERE id=?', 'phase-1');
      const imported = await submit('feature.plan.import', { phaseId: 'phase-1', plan: { schemaVersion: 1,
        feature: { title: `Independent ${index}`, description: null, labels: [], sourceRefs: [] },
        tasks: [{ id: `draft-${index}`, title: 'Draft', acceptance: { criteria: ['plan'] }, dependsOn: [] }],
      } }, Number(phase.revision));
      if (imported.status !== 'completed') throw Error('import_failed');
      const feature = (imported.result as { feature: { id: string; revision: number } }).feature;
      const planned = await submit('planning.start', { schemaVersion: 1, projectId: f.projectId,
        phaseId: 'phase-1', featureId: feature.id, requirementRefs: [], constraints: [], acceptance: { criteria: ['plan'] },
        strategy: { approvalMode: 'manual', taskLimit: null }, budget: {
          batch: { maxRuns: 1, maxTotalAttempts: 1, maxRuntimeStarts: 1, maxNoProgressRuns: 1, deadlineUtcMs: F007_NOW_BASE + 3600000 },
          run: { maxAttemptsPerRun: 1, runTimeLimitMs: 3600000 },
        } }, feature.revision);
      if (planned.status !== 'accepted' || !('runId' in planned)) throw Error('plan_not_accepted');
      runs.push(String(planned.runId));
    }
    await f.core.workExecution.scan();
    await expect.poll(() => f.query("SELECT count(*) AS n FROM sessions WHERE status='started'").n, { timeout: 20000 }).toBe(5);
    expect(f.query("SELECT count(*) AS n FROM execution_slot_claims WHERE state='held'").n).toBe(5);
    expect(f.query("SELECT count(*) AS n FROM runs WHERE purpose='plan' AND status='queued'").n).toBe(1);
    expect(f.query('SELECT count(*) AS n FROM task_claim_receipts').n).toBe(5);
    await f.core.workExecution.scan();
    expect(f.query('SELECT count(*) AS n FROM task_claim_receipts').n).toBe(5);
    expect(f.query('SELECT count(*) AS n FROM attempts').n).toBe(5);
    expect(f.query("SELECT count(*) AS n FROM runs WHERE status='running' AND reason='planning_task_not_pending'").n).toBe(0);
    // A quarantined slot remains occupied; it cannot be reclaimed as spare capacity.
    f.session.transactWrite('test.quarantineSlot', () => {
      f.session.database.prepare("UPDATE execution_slot_claims SET state='quarantined',reason='test_uncertain',revision=revision+1 WHERE run_id=?").run(runs[0]);
    });
    await f.core.workExecution.scan();
    expect(f.query('SELECT count(*) AS n FROM attempts').n).toBe(5);
    const revision = Number(f.query('SELECT revision FROM runs WHERE id=?', runs[1]).revision);
    await submit('execution.cancel', { runId: runs[1], batchId: null }, revision);
    await expect.poll(() => f.query('SELECT status FROM runs WHERE id=?', runs[1]).status,
      { timeout: 15000 }).toBe('cancelled');
    await f.core.workExecution.settleDispatch(f.projectId, runs[1]!);
    await f.core.workExecution.scan();
    await expect.poll(() => f.query('SELECT count(*) AS n FROM attempts').n, { timeout: 15000 }).toBe(6);
    expect(f.query("SELECT count(*) AS n FROM execution_slot_claims WHERE state IN ('held','quarantined')").n).toBe(5);
  } finally { f.gate.release(); await f.close(); }
});
