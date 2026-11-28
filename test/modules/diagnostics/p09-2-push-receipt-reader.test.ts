import { expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import { gitPushObservationId } from '../../../packages/core/src/ports/auto-push.ts';
import type { GitPushObservationReceipt } from '../../../packages/core/src/ports/auto-push.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

function fixture() {
  const box = createTempSandbox('push-observer-'), rows: any[] = [], records: StructuredLogRecord[] = [];
  const commit = 'a'.repeat(40);
  const state = { status: 'unknown' };
  const db = { inTransaction: false, prepare(sql: string) { return {
    get(...args: any[]) {
      if (sql.includes('sqlite_master')) return ['attempt_notifications','git_pushes','git_operations'].includes(args[0]) ? {} : undefined;
      if (sql.includes('max(sequence)')) return { value: 0 };
      if (sql.includes('FROM git_operations')) return { id: 'op', project_id: 'p', feature_id: 'f', run_id: 'r', attempt_id: 'a',
        revision: 2, execution_version: 1, operation_type: 'task_commit', status: 'succeeded', actual_commit: commit };
      if (sql.startsWith('SELECT id,project_id,feature_id,run_id,task_id,session_id')) return { id: 'a', project_id: 'p', feature_id: 'f', run_id: 'r', task_id: 't', session_id: null };
      if (sql.startsWith('SELECT id,project_id,feature_id,batch_id')) return { id: args[1], project_id: 'p', feature_id: 'f', batch_id: 'b', status: 'succeeded', reason: null };
      if (sql.includes('FROM git_pushes')) return { run_id: 'r', commit_sha: commit, status: state.status };
      if (sql.startsWith('SELECT 1 FROM attempt_notifications')) return rows.find(r => args.slice(2).includes(r.notification_id));
      return undefined;
    }, all(...args: any[]) {
      if (sql.includes('PRAGMA table_info(git_operations)')) return ['status','actual_commit','duration_ms','reason_code','receipt','execution_version'].map(name => ({ name }));
      if (sql.includes("LIKE 'git-push-observation:%'")) return rows.filter(row => row.rowid > args[0]);
      return [];
    },
  }; } };
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const options = { session: { database: db } as never, dataRoot: box.path, logger, streamId: 'root' };
  const seed: GitPushObservationReceipt = { schemaVersion: 1, operationId: 'op', pushAttemptId: randomUUID(),
    context: { projectId: 'p', runId: 'r', featureId: 'f', batchId: 'b', attemptId: 'a', taskId: 't', executionVersion: 1 }, commitSha: commit,
    phase: 'started', outcome: 'reconcile_required', occurredAtUtcMs: 100, startedAtUtcMs: 100, endedAtUtcMs: null };
  function append(receipt: GitPushObservationReceipt) {
    const body = JSON.stringify(receipt); rows.push({ rowid: rows.length + 1, project_id: 'p', attempt_id: 'a',
      notification_id: gitPushObservationId(receipt), receipt: body, request_digest: createHash('sha256').update(body).digest('hex') });
  }
  return { box, rows, records, options, append, seed, state };
}
it('[case:push-replay] replays frozen successful receipt with stable identity and never copies current Attempt duration', () => {
  const f = fixture(); let log = createExecutionProgressLog(f.options);
  try {
    log.tick(); f.append(f.seed); log.tick();
    expect(f.records[0]).toMatchObject({ status: 'pending_reconciliation', runId: 'r', attemptId: 'a' });
    f.state.status = 'succeeded'; f.append({ ...f.seed, phase: 'reconciled', outcome: 'succeeded', occurredAtUtcMs: 200, startedAtUtcMs: null });
    log.tick(); log.tick();
    const done = f.records.at(-1)!;
    expect(done).toMatchObject({ event: 'execution.progress.git_push_completed', status: 'succeeded' });
    expect(done).not.toHaveProperty('durationMs');
    log.close(); f.records.length = 0; log = createExecutionProgressLog(f.options); log.tick();
    expect(f.records).toHaveLength(1); expect(f.records[0]!.eventId).toBe(done.eventId);
  } finally { log.close(); f.box.cleanup(); }
});
it('[case:push-unconfirmed] rejects success without durable delivery confirmation or with mismatched immutable identity', () => {
  const f = fixture(); const log = createExecutionProgressLog(f.options);
  try {
    f.append({ ...f.seed, phase: 'finished', outcome: 'succeeded', endedAtUtcMs: 120, occurredAtUtcMs: 130 });
    log.tick(); expect(f.records).toHaveLength(0); expect(log.diagnostics().gaps).toContain('progress_git_push_receipt_invalid');
    f.state.status = 'succeeded'; f.append({ ...f.seed, context: { ...f.seed.context, runId: 'wrong' }, phase: 'reconciled', outcome: 'succeeded' });
    log.tick(); expect(f.records).toHaveLength(0);
    f.rows.at(-1).request_digest = '0'.repeat(64); log.close();
  } finally { log.close(); f.box.cleanup(); }
});
it('[case:push-sink-failure] output failures do not mutate receipts or delivery state and cannot launch Git', () => {
  const f = fixture(), logger = { child: () => logger, log: () => Promise.reject(Error('sink')) };
  const log = createExecutionProgressLog({ ...f.options, logger: logger as any });
  try {
    f.append(f.seed); const snapshot = JSON.stringify(f.rows);
    expect(() => log.tick()).not.toThrow(); expect(JSON.stringify(f.rows)).toBe(snapshot); expect(f.state.status).toBe('unknown');
  } finally { log.close(); f.box.cleanup(); }
});
