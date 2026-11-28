import { progressFactsDatabase as baseDb } from '../../helpers/progress-facts-fixture.ts';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

it('[case:frozen-identity] does not attach an event without frozen run identity to the latest Run', () => {
  const box = createTempSandbox('p09-2-identity-');
  const db = baseDb();
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger });
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-task', 'p', 'task.claimed', 'task', 't', null, null, 'scheduling', '{}', 3000);
    log.tick();
    expect(records).toHaveLength(0);
    expect(log.diagnostics().gaps).toContain('progress_identity_unknown');
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:claim-receipt] associates the exact committed claim receipt, never the latest attempt', () => {
  const box = createTempSandbox('p09-2-claim-');
  const db = baseDb();
  db.exec('CREATE TABLE task_claim_receipts (id TEXT, project_id TEXT, attempt_id TEXT, receipt TEXT)');
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger });
  try {
    log.tick();
    db.prepare('INSERT INTO task_claim_receipts VALUES (?,?,?,?)').run('claim-1', 'p', 'old-attempt',
      JSON.stringify({ eventId: 'event-claim', claimKey: 'claim-1', attempt: { id: 'old-attempt', projectId: 'p', runId: 'old', taskId: 't', featureId: 'f' }, batchId: 'batch-old' }));
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-claim', 'p', 'task.claimed', 'task', 't', null, null, null, '{"claimed":true}', 3000);
    log.tick();
    expect(records.find(record => record.event === 'execution.progress.task_claimed')).toMatchObject({ runId: 'old', attemptId: 'old-attempt', taskId: 't' });
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:claim-corrupt-receipt] refuses inconsistent immutable claim identities', () => {
  const box = createTempSandbox('p09-2-claim-invalid-');
  const db = baseDb();
  db.exec('CREATE TABLE task_claim_receipts (id TEXT, project_id TEXT, attempt_id TEXT, receipt TEXT)');
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger });
  try {
    log.tick();
    db.prepare('INSERT INTO task_claim_receipts VALUES (?,?,?,?)').run('claim-1', 'p', 'old-attempt',
      JSON.stringify({ eventId: 'event-claim', claimKey: 'claim-1', attempt: { id: 'new-attempt', projectId: 'p', runId: 'new', taskId: 't', featureId: 'f' }, batchId: 'batch-new' }));
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-claim', 'p', 'task.claimed', 'task', 't', null, null, null, '{}', 3000);
    log.tick();
    expect(records).toHaveLength(0);
    expect(log.diagnostics().gaps).toContain('progress_identity_mismatch');
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:cross-project] rejects an attempt/run mismatch instead of projecting onto another Run', () => {
  const box = createTempSandbox('p09-2-cross-project-');
  const db = baseDb();
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger });
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-mismatch', 'p', 'task.claimed', 'task', 't', 'old', 'new-attempt', 'scheduling', '{}', 3000);
    log.tick();
    expect(records).toHaveLength(0);
    expect(log.diagnostics().gaps).toContain('progress_identity_mismatch');
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:git-missing-receipt] never emits a successful Git node without its matching durable receipt', () => {
  const box = createTempSandbox('p09-2-git-receipt-');
  const db = baseDb();
  db.exec(`ALTER TABLE state_events ADD COLUMN aggregate_revision INTEGER;
    CREATE TABLE git_operations(id TEXT,project_id TEXT,feature_id TEXT,run_id TEXT,attempt_id TEXT,revision INTEGER,
      operation_type TEXT,status TEXT,actual_commit TEXT,duration_ms INTEGER,reason_code TEXT,receipt TEXT);
    INSERT INTO git_operations VALUES('op','p','f','old','old-attempt',2,'task_commit','succeeded',
      '${'a'.repeat(40)}',20,NULL,NULL)`);
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger });
  try {
    log.tick();
    db.prepare(`INSERT INTO state_events(sequence,id,project_id,event_type,aggregate_type,aggregate_id,run_id,attempt_id,
      execution_stage,payload,occurred_at,aggregate_revision) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(1, 'event-git', 'p', 'git.operation.settled', 'git_operation', 'op', 'old', 'old-attempt', null,
        '{"operationId":"op","status":"succeeded"}', 3000, 2);
    log.tick();
    expect(records.some(record => record.event === 'execution.progress.git_commit_completed')).toBe(false);
    expect(log.diagnostics().gaps).toContain('progress_git_receipt_unavailable');
    db.prepare('UPDATE git_operations SET receipt=? WHERE id=?').run(JSON.stringify({ schemaVersion: 1, operationId: 'op', status: 'succeeded',
      actualCommit: 'a'.repeat(40), durationMs: 20, reasonCode: null }), 'op');
    db.prepare(`INSERT INTO state_events(sequence,id,project_id,event_type,aggregate_type,aggregate_id,run_id,attempt_id,
      execution_stage,payload,occurred_at,aggregate_revision) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(2, 'event-git-recovered', 'p', 'git.operation.settled', 'git_operation', 'op', 'old', 'old-attempt', null,
        '{"operationId":"op","status":"succeeded"}', 3001, 2);
    log.tick();
    expect(records.find(record => record.event === 'execution.progress.git_commit_completed')).toMatchObject({
      runId: 'old', attemptId: 'old-attempt', status: 'succeeded', durationMs: 20 });
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:dual-output] keeps the text output available when structured output fails', () => {
  const box = createTempSandbox('p09-2-output-');
  const db = baseDb();
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path,
    textEnabled: true, structuredEnabled: true,
    logger: { child: () => undefined as never, log: () => { throw new Error('sink down'); } },
    mirrorLogger: { child: () => undefined as never, log: () => { throw new Error('mirror down'); } },
    onError: () => undefined });
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'event-run', 'p', 'execution.run.resumed', 'run', 'new', 'new', null, 'execution', '{}', 3000);
    log.tick();
    expect(readFileSync(join(box.path, 'logs', 'batches', 'batch-new.log'), 'utf8')).toContain('P09-F02');
    expect(() => log.tick()).not.toThrow();
  } finally { log.close(); db.close(); box.cleanup(); }
});
