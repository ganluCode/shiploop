import { expect, it } from 'vitest';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createSqliteVerificationStore } from '../../../packages/core/src/adapters/sqlite/verification-store.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import { verificationReceipt } from '../../../packages/core/src/application/verification-observation.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

/** Phase-only: real SQLite receipts and rebuilt read-only observer; no model or production Host. */
it('[case:receipt-restart] persists cancelled batch boundaries and replays the same finish after observer restart', async () => {
  const f = await openBindingFixture();
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  let log = createExecutionProgressLog({ session: f.session, dataRoot: f.box.dataRoot, logger });
  try {
    const { receipt: claim } = f.claimAndLaunch('t-1');
    const a = claim.attempt;
    log.tick();
    const store = createSqliteVerificationStore(f.session, { nowUtcMs: () => BINDING_NOW });
    const check = { checkKey: 'unit', scope: 'task' as const, kind: 'command' as const, argv: ['node', 'check.js'], cwdRef: null,
      environmentRef: null, timeout: 1000, required: true, requirementRefs: [] };
    const counters = f.session.database.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').all();
    const created = store.createVerificationBatch({ batchId: 'observation-batch', projectId: f.projectId, featureId: f.featureId,
      runId: f.runId, taskId: 't-1', attemptId: a.id, executionVersion: a.executionVersion, operation: 'TaskVerification.local',
      codeDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64), environmentSummary: {}, checkSnapshot: [check],
      selection: { schemaVersion: 1, mode: 'candidates', reason: 'test', selectedCheckKeys: ['unit'] }, startedAtUtcMs: BINDING_NOW });
    const start = verificationReceipt(created.batch, 'started');
    store.recordObservation!(start); store.recordObservation!(start);
    log.tick();
    expect(records.filter(record => record.event === 'execution.progress.verification_started')).toHaveLength(1);
    const finished = store.finalizeVerificationBatch({ projectId: f.projectId, batchId: created.batch.id,
      expectedRevision: 1, status: 'inconclusive', endedAtUtcMs: BINDING_NOW + 10 });
    const end = verificationReceipt(finished, 'finished', f.runId, 'cancelled');
    store.recordObservation!(end); store.recordObservation!(end);
    log.tick();
    const first = records.filter(record => record.event === 'execution.progress.verification_finished');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ runId: f.runId, attemptId: a.id, status: 'cancelled', durationMs: 10, errorCode: 'verification_cancelled' });
    expect(f.session.database.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').all()).toEqual(counters);
    expect(() => store.recordObservation!({ ...end, context: { ...end.context, runId: 'other' } })).toThrow();
    log.close(); records.length = 0;
    log = createExecutionProgressLog({ session: f.session, dataRoot: f.box.dataRoot, logger });
    log.tick();
    expect(records.filter(record => record.event === 'execution.progress.verification_started')).toHaveLength(0);
    expect(records.find(record => record.event === 'execution.progress.verification_finished')).toMatchObject({ eventId: first[0]!.eventId, observationOrigin: 'recovered' });
  } finally { log.close(); f.close(); }
});
