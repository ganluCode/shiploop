import Database from 'better-sqlite3';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { progressFactsDatabase } from '../../helpers/progress-facts-fixture.ts';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import { recordFinalizationCloseoutObservation } from '../../../packages/core/src/adapters/sqlite/finalization-closeout-observation.ts';
import type { SqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';
import type { FinalizationCompletionResult } from '../../../packages/core/src/ports/finalization-completion.ts';

/** Phase-only SQLite/progress replay scenario; no model, Git write or production Host. */
it('[case:sqlite-reopen] reopens immutable finalization receipts on the exact control Run with no business writes', () => {
  const box = createTempSandbox('p09-2-finalization-closeout-');
  const path = join(box.path, 'metadata.sqlite');
  let db = progressFactsDatabase(path);
  const session = () => ({ database: db, transactWrite: (_operation: string, callback: () => unknown) => db.transaction(callback)() }) as unknown as SqliteStorageSession;
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: value => { records.push(value); } } });
  try {
    db.exec(`ALTER TABLE runs ADD COLUMN revision INTEGER DEFAULT 2;
      ALTER TABLE runs ADD COLUMN input_snapshot TEXT DEFAULT '{}';
      ALTER TABLE attempts ADD COLUMN execution_version INTEGER DEFAULT 1;
      ALTER TABLE attempts ADD COLUMN input_snapshot TEXT DEFAULT '{}';
      UPDATE runs SET batch_id='batch-old';
      CREATE TABLE attempt_notifications(id TEXT PRIMARY KEY,project_id TEXT,attempt_id TEXT,notification_id TEXT,request_digest TEXT,receipt TEXT,
        UNIQUE(attempt_id,notification_id));
      CREATE TABLE verification_batches(id TEXT,revision INTEGER,feature_id TEXT,project_id TEXT,run_id TEXT,task_id TEXT,attempt_id TEXT,
        status TEXT,operation TEXT,execution_version INTEGER,environment_summary TEXT,code_digest TEXT,started_at INTEGER,ended_at INTEGER);
      CREATE TABLE git_operations(id TEXT,project_id TEXT,feature_id TEXT,run_id TEXT,attempt_id TEXT,revision INTEGER,operation_type TEXT,
        status TEXT,actual_commit TEXT,duration_ms INTEGER,reason_code TEXT,receipt TEXT,execution_version INTEGER,verification_refs TEXT);`);
    const digest = 'a'.repeat(64);
    db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(JSON.stringify({ finalization: { kind: 'finalization-only', historicalRunId: 'old',
      historicalBatchId: 'batch-old', planDigest: digest, retainedTaskIds: ['t'] } }), 'new');
    db.prepare('UPDATE attempts SET input_snapshot=? WHERE id=?').run(JSON.stringify({ approval: { planDigest: digest } }), 'old-attempt');
    db.prepare('INSERT INTO verification_batches VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('v', 2, 'f', 'p', 'old', 't', 'old-attempt', 'passed', 'FeatureVerification.full', 1,
        JSON.stringify({ verificationControlRunId: 'new' }), digest, 1000, 2000);
    db.prepare('INSERT INTO git_operations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('g', 'p', 'f', 'old', 'old-attempt', 2, 'feature_final_commit', 'succeeded', 'c'.repeat(40), 1, null, '{}', 1,
        JSON.stringify([{ kind: 'verification_batch', id: 'v', digest }]));
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'e', 'p', 'feature.finalized', 'feature', 'f', null, null, null,
      JSON.stringify({ runId: 'new', batchId: 'batch-old', outcome: 'completed', deliveryStatus: 'succeeded', operationId: 'g' }), 3000);
    const result: FinalizationCompletionResult = { schemaVersion: 1, projectId: 'p', featureId: 'f', runId: 'new', batchId: 'batch-old',
      status: 'completed', reason: 'feature_finalized', runStatus: 'succeeded', featureStatus: 'completed', deliveryStatus: 'succeeded', missingSteps: [],
      approval: { required: true, valid: true, approvalItemId: null, reason: null },
      commit: { required: true, operationId: 'g', status: 'succeeded', deliveryStatus: 'succeeded', reused: false, reason: null }, runtimeStarts: 0, newAttempts: 0 };
    recordFinalizationCloseoutObservation(session(), { result, runRevision: 2, occurredAtUtcMs: 4000 }, 'old-attempt');
    recordFinalizationCloseoutObservation(session(), { result, runRevision: 2, occurredAtUtcMs: 8000 }, 'old-attempt');
    expect(db.prepare('SELECT count(*) n FROM attempt_notifications').get()).toEqual({ n: 1 });
    db.close(); db = new Database(path);
    const log = createExecutionProgressLog({ session: session(), dataRoot: box.path, logger, streamId: 'phase-test' });
    try {
      const before = db.prepare('SELECT total_changes() n').get();
      log.tick(); log.tick();
      expect(db.prepare('SELECT total_changes() n').get()).toEqual(before);
      const nodes = records.filter(value => value.event === 'execution.progress.feature_closeout_completed');
      expect(nodes).toHaveLength(1);
      expect(nodes[0]).toMatchObject({ runId: 'new', attemptId: 'old-attempt', verificationBatchId: 'v', gitOperationId: 'g', status: 'succeeded' });
      expect(log.diagnostics().gaps).not.toContain('progress_finalization_closeout_invalid');
    } finally { log.close(); }
  } finally { db.close(); box.cleanup(); }
});
