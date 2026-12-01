/** Phase-only SQLite assets. Task execution status: not_run. Temporary database/Git fixtures only. */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openClaimFixture } from '../../../helpers/p03-4/task-claim-fixture.ts';
import { NOW } from '../../../helpers/p03-3/budget-fixture.ts';
import { openSqliteStorageSession } from '../../../../packages/core/src/adapters/sqlite/session.ts';
import { createSqliteAtomicCommandStore } from '../../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createSqliteExecutionAccess } from '../../../../packages/core/src/adapters/sqlite/execution-store.ts';
import { createSqlitePauseFactReader } from '../../../../packages/core/src/adapters/sqlite/run-verification-poc.ts';
import { createCommandService } from '../../../../packages/core/src/application/command-service.ts';
import { createSqliteVerificationStore } from '../../../../packages/core/src/adapters/sqlite/verification-store.ts';
import { assertModelTransition } from '../../../../packages/core/src/ports/run-verification-poc/transaction-guard.ts';

describe('Phase: SQLite authority and model CAS', () => {
  it('two independent connections after a barrier: one business transition; replay adds no events', async () => {
    const f = await openClaimFixture();
    const second = openSqliteStorageSession({ path: f.box.session.path });
    try {
      const services = [f.box.session, second].map(session => createCommandService({
        atomicStore: createSqliteAtomicCommandStore(session, { nowUtcMs: () => NOW }, { runPause: true }), nowUtcMs: () => NOW,
      }));
      const before = f.snapshot();
      const revision = (before.runs![0] as { revision: number }).revision;
      const envelopes = services.map(() => ({ schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(NOW).toISOString(),
        operation: 'execution.pause', scope: f.box.scope, expectedRevision: revision, payload: { runId: f.ids.runId, batchId: null } }));
      let release!: () => void; const barrier = new Promise<void>(resolve => { release = resolve; });
      const pending = services.map(async (service, index) => { await barrier; return service.submit(f.box.owner, envelopes[index]); });
      release();
      const receipts = await Promise.all(pending);
      expect(receipts.filter(r => r.status === 'completed')).toHaveLength(1);
      expect(receipts.filter(r => r.status === 'rejected')).toHaveLength(1);
      const winner = receipts.findIndex(r => r.status === 'completed');
      const after = f.snapshot();
      const replay = await services[winner]!.submit(f.box.owner, envelopes[winner]);
      expect(replay).toMatchObject({ replayed: true, status: 'completed' });
      expect(f.snapshot()).toEqual(after);
      for (const table of ['tasks', 'attempts', 'execution_batches', 'task_attempt_reservations', 'runtime_start_reservations', 'workspace_leases']) {
        expect(after[table]).toEqual(before[table]);
      }
      const events = f.box.session.database.prepare("SELECT * FROM state_events WHERE event_type='execution.run.paused'").all();
      expect(events).toHaveLength(1);
      expect(after.runs![0]).toMatchObject({ revision: revision + 1, status: 'paused' });
      console.info(JSON.stringify({ trigger: 'same-revision-barrier', revision, before, after }));
    } finally { second.close(); f.box.close(); }
  });

  it.each(['source', 'target', 'transaction'] as const)('%s fault leaves no partial business state or success event', async fault => {
    const f = await openClaimFixture();
    try {
      const session = f.box.session;
      const attempt = f.store().claimTask(f.input()).receipt.attempt;
      createSqliteVerificationStore(session, { nowUtcMs: () => NOW }).createVerificationBatch({
        batchId: randomUUID(), projectId: attempt.projectId, featureId: attempt.featureId, runId: attempt.runId,
        taskId: attempt.taskId, attemptId: attempt.id, executionVersion: attempt.executionVersion,
        operation: 'task.verify.checks', codeDigest: 'ab'.repeat(32), policyDigest: 'cd'.repeat(32), environmentSummary: {},
        checkSnapshot: [{ checkKey: 'unit', scope: 'task', kind: 'command', argv: ['node', '--version'],
          cwdRef: null, environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }],
        selection: { schemaVersion: 1, mode: 'full_fallback', reason: 'phase fixture', selectedCheckKeys: ['unit'] }, startedAtUtcMs: NOW,
      });
      const access = createSqliteExecutionAccess(session, { nowUtcMs: () => NOW });
      const reader = createSqlitePauseFactReader(session, access.getExecutionRunInTransaction);
      const snapshot = () => ({ ...f.snapshot(), verification: session.database.prepare('SELECT * FROM verification_batches ORDER BY id').all(),
        checks: session.database.prepare('SELECT * FROM check_results ORDER BY id').all() });
      const before = snapshot();
      const revision = session.database.prepare<[string], { revision: number }>('SELECT revision FROM runs WHERE id=?').get(f.ids.runId)!.revision;
      let primitiveReached = false;
      expect(() => session.transactWrite('phase.model-fault', () => {
        const facts = reader.read(f.ids.projectId, f.ids.runId);
        if (fault !== 'transaction') {
          assertModelTransition(facts.identity, () => reader.read(f.ids.projectId, f.ids.runId), 'run', 'paused', () => ({
            kind: 'allowed', source: fault === 'source' ? 'paused' : facts.run.run?.status === 'running' ? 'running' : 'queued', target: fault === 'target' ? 'running' : 'paused', next: { kind: 'none' },
          }));
        }
        primitiveReached = true;
        access.requestExecutionPauseInTransaction({ projectId: f.ids.projectId, targetKind: 'run', targetId: f.ids.runId, expectedRevision: facts.identity.runRevision });
        throw new Error('fault after primitive and success event');
      })).toThrow();
      expect(primitiveReached).toBe(fault === 'transaction');
      const after = snapshot(); expect(after).toEqual(before);
      console.info(JSON.stringify({ trigger: fault, revision, before, after }));
    } finally { f.box.close(); }
  });
});
