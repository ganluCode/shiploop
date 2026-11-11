import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prepareEligibleFixture, retryCommandsFor, retryPayload } from '../../helpers/p03-9/finalization-retry-fixture.ts';
import { createSqliteDispatchRecovery } from '../../../packages/core/src/adapters/sqlite/dispatch-recovery.ts';
import { NOW } from '../../helpers/p03-3/budget-fixture.ts';

it('explicitly revises a safely failed finalization Batch without reopening it, replaying work or resetting counters', async () => {
  const f = await prepareEligibleFixture();
  try {
    const ordinaryFailure = await f.box.services.commands.submit(f.box.owner, f.box.revisionEnvelope(f.ids.batchId));
    expect(ordinaryFailure.status).toBe('rejected');
    if (ordinaryFailure.status === 'rejected') expect(ordinaryFailure.error.details).toMatchObject({ reason: 'batch_not_active' });
    const receipt = await retryCommandsFor(f).submit(randomUUID(), retryPayload(f));
    expect(receipt.status).toBe('completed');
    if (receipt.status !== 'completed') throw new Error('retry-final rejected');
    const runId = (receipt.result as { runId: string }).runId;
    const db = f.box.session.database;
    db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(runId);
    db.prepare("UPDATE execution_batches SET status='failed' WHERE id=?").run(f.ids.batchId);
    f.box.session.transactWrite('test.stoppedDispatch', () => createSqliteDispatchRecovery(f.box.session).releaseForRun(f.ids.runId, NOW));
    const oldAttempt = db.prepare("SELECT id FROM attempts WHERE status='succeeded' LIMIT 1").get() as { id: string };
    db.prepare("UPDATE attempts SET status='verifying' WHERE id=?").run(oldAttempt.id);
    const active = await f.box.services.commands.submit(f.box.owner, f.box.revisionEnvelope(f.ids.batchId));
    expect(active.status).toBe('rejected');
    db.prepare("UPDATE attempts SET status='succeeded' WHERE id=?").run(oldAttempt.id);
    const history = () => ({ tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
      attempts: db.prepare('SELECT * FROM attempts ORDER BY id').all(), runs: db.prepare('SELECT * FROM runs ORDER BY id').all() });
    const before = history();
    const counters = db.prepare('SELECT runs_created,attempts_created,runtime_starts,no_progress_runs FROM execution_batches WHERE id=?').get(f.ids.batchId);
    const envelope = f.box.revisionEnvelope(f.ids.batchId);
    const revised = await f.box.services.commands.submit(f.box.owner, envelope);
    expect(revised.status, JSON.stringify({ revised,
      tasks: db.prepare('SELECT status,manual_block FROM tasks').all(),
      runs: db.prepare('SELECT id,status,purpose FROM runs').all(),
      leases: db.prepare('SELECT * FROM workspace_leases').all(),
      claims: db.prepare('SELECT state FROM run_dispatch_claims').all() })).toBe('completed');
    expect(history()).toEqual(before);
    expect(db.prepare('SELECT status,budget_revision FROM execution_batches WHERE id=?').get(f.ids.batchId))
      .toEqual({ status: 'failed', budget_revision: 2 });
    expect(db.prepare('SELECT runs_created,attempts_created,runtime_starts,no_progress_runs FROM execution_batches WHERE id=?').get(f.ids.batchId)).toEqual(counters);
    expect((await f.box.services.commands.submit(f.box.owner, envelope)).replayed).toBe(true);
    const stale = await f.box.services.commands.submit(f.box.owner, { ...envelope, commandId: randomUUID() });
    expect(stale.status).toBe('rejected');
    if (stale.status === 'rejected') expect(stale.error.details).toMatchObject({ reason: 'budget_revision_stale' });
    for (const status of ['cancelled', 'succeeded']) {
      db.prepare('UPDATE execution_batches SET status=? WHERE id=?').run(status, f.ids.batchId);
      const denied = await f.box.services.commands.submit(f.box.owner, { ...f.box.revisionEnvelope(f.ids.batchId), expectedRevision: 2 });
      expect(denied.status, JSON.stringify(denied)).toBe('rejected');
    }
  } finally { f.box.close(); }
});
