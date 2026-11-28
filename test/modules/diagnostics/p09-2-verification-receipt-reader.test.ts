import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import { verificationReceipt } from '../../../packages/core/src/application/verification-observation.ts';
import type { VerificationBatchRecord } from '../../../packages/core/src/ports/verification-store.ts';
import type { VerificationObservationReceipt } from '../../../packages/core/src/ports/verification-observation.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

function fixture() {
  const box = createTempSandbox('verification-observer-');
  const records: StructuredLogRecord[] = [], rows: any[] = [];
  const paused: { reason: string | null } = { reason: null };
  const batch = { id: 'batch', revision: 1, status: 'running', projectId: 'p', featureId: 'f', runId: 'old',
    taskId: 't', attemptId: 'a', executionVersion: 2, operation: 'FeatureVerification.full',
    environmentSummary: { verificationControlRunId: 'final' }, startedAtUtcMs: 100, endedAtUtcMs: null } as unknown as VerificationBatchRecord;
  const db = { inTransaction: false, prepare(sql: string) {
    return {
      get(...args: any[]) {
        if (sql.includes('sqlite_master')) return ['attempt_notifications', 'verification_batches'].includes(args[0]) ? { value: 1 } : undefined;
        if (sql.includes('max(rowid)')) return { value: rows.length };
        if (sql.includes('max(sequence)')) return { value: 0 };
        if (sql.startsWith('SELECT * FROM verification_batches')) return { id: batch.id, revision: batch.revision, feature_id: batch.featureId, run_id: batch.runId,
          attempt_id: batch.attemptId, task_id: batch.taskId, execution_version: batch.executionVersion, status: batch.status, operation: batch.operation,
          started_at: batch.startedAtUtcMs, ended_at: batch.endedAtUtcMs, environment_summary: JSON.stringify(batch.environmentSummary) };
        if (sql.startsWith('SELECT id,project_id,feature_id,run_id,task_id,session_id')) return { id: 'a', project_id: 'p', feature_id: 'f', run_id: 'old', task_id: 't', session_id: null };
        if (sql.startsWith('SELECT id,project_id,feature_id,batch_id')) return { id: args[1], project_id: 'p', feature_id: 'f', batch_id: 'parent', status: 'running', reason: null };
        return undefined;
      },
      all(...args: any[]) {
        if (sql.includes('FROM attempt_notifications')) return rows.filter(row => row.rowid > args[0]);
        if (sql.includes("FROM runs WHERE status='paused'") && paused.reason) return [{ id: 'final', project_id: 'p', feature_id: 'f', batch_id: 'parent', status: 'paused', reason: paused.reason }];
        return [];
      },
    };
  } };
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const options = { session: { database: db } as never, dataRoot: box.path, logger, streamId: 'root' };
  function append(receipt: VerificationObservationReceipt) {
    const body = JSON.stringify(receipt);
    rows.push({ rowid: rows.length + 1, id: `receipt-${rows.length}`, project_id: 'p', attempt_id: 'a', receipt: body,
      notification_id: `verification-observation:${receipt.batchId}:${receipt.phase}`,
      request_digest: createHash('sha256').update(body).digest('hex') });
  }
  return { box, records, batch, append, options, paused };
}
it('reads exact control Run and anchor identities, emits once, and replays only the terminal fact after restart', () => {
  const f = fixture(); let log = createExecutionProgressLog(f.options);
  try {
    log.tick();
    f.append(verificationReceipt(f.batch, 'started', 'final'));
    log.tick();
    expect(f.records).toHaveLength(1);
    expect(f.records[0]).toMatchObject({ event: 'execution.progress.verification_started', runId: 'final', attemptId: 'a', verificationScope: 'feature' });
    Object.assign(f.batch, { status: 'inconclusive', revision: 2, endedAtUtcMs: 200 });
    f.append(verificationReceipt(f.batch, 'finished', 'final', 'cancelled'));
    log.tick(); log.tick();
    expect(f.records).toHaveLength(2);
    const finished = f.records[1]!;
    expect(finished).toMatchObject({ event: 'execution.progress.verification_finished', runId: 'final', status: 'cancelled', durationMs: 100 });
    log.close(); f.records.length = 0;
    log = createExecutionProgressLog(f.options); log.tick();
    expect(f.records).toHaveLength(1);
    expect(f.records[0]).toMatchObject({ eventId: finished.eventId, observationOrigin: 'recovered' });
  } finally { log.close(); f.box.cleanup(); }
});
it('rejects receipt identity or digest mismatch instead of attaching it to another Run', () => {
  const f = fixture(); const log = createExecutionProgressLog(f.options);
  try {
    log.tick();
    f.append(verificationReceipt(f.batch, 'started', 'other-run'));
    log.tick();
    expect(f.records).toHaveLength(0);
    expect(log.diagnostics().gaps).toContain('progress_verification_receipt_invalid');
  } finally { log.close(); f.box.cleanup(); }
});
it.each([
  ['approval_manual_block', 'review_approval'],
  ['task_check_policy_missing', 'review_configuration'],
])('retains the persisted finalization or prelaunch gate %s without inventing a batch', (reason, nextAction) => {
  const f = fixture(); f.paused.reason = reason; const log = createExecutionProgressLog(f.options);
  try {
    log.tick();
    expect(f.records.find(record => record.event === 'execution.progress.run_paused')).toMatchObject({ runId: 'final', facts: { result: { status: nextAction } } });
    expect(f.records.some(record => record.event === 'execution.progress.verification_started')).toBe(false);
  } finally { log.close(); f.box.cleanup(); }
});

it('does not let output failure trigger any check execution or change the persistent facts', () => {
  const f = fixture(); const logger = { child: () => logger, log: () => { throw new Error('sink unavailable'); } };
  const log = createExecutionProgressLog({ ...f.options, logger });
  try {
    log.tick(); f.append(verificationReceipt(f.batch, 'started', 'final'));
    const before = structuredClone(f.batch);
    expect(() => log.tick()).not.toThrow();
    expect(f.batch).toEqual(before);
    expect(log.diagnostics().gaps).toContain('progress_output_unavailable');
  } finally { log.close(); f.box.cleanup(); }
});
