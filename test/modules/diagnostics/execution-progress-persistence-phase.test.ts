import Database from 'better-sqlite3';
import { join } from 'node:path';
import { readFileSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { progressFactsDatabase } from '../../helpers/progress-facts-fixture.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

function event(db: Database.Database, sequence: number, payload = '{}', runId = 'old', attemptId: string | null = 'old-attempt') {
  db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(sequence, `event-${sequence}`, 'p', 'task.claimed', 'task', 't', runId, attemptId, 'scheduling', payload, 3000 + sequence);
}
function observe(db: Database.Database, root: string, records: StructuredLogRecord[]) {
  return createExecutionProgressLog({ session: { database: db } as any, dataRoot: root,
    logger: createStructuredLogger({ sink: { write(record) { records.push(record); } } }) });
}

it('[case:restart-rollback-cursor] reopens real SQLite and a persisted cursor without exposing rolled-back facts or replaying consumed events', () => {
  const box = createTempSandbox('progress-restart-');
  const path = join(box.path, 'facts.sqlite');
  let db = progressFactsDatabase(path);
  const records: StructuredLogRecord[] = [];
  let log = observe(db, box.path, records);
  try {
    log.tick();
    db.exec('BEGIN'); event(db, 1); log.tick();
    expect(records).toHaveLength(0);
    expect(log.diagnostics().gaps).toContain('progress_uncommitted_read_deferred');
    expect(readFileSync(join(box.path, 'logs', 'batches', '.cursor'), 'utf8')).toBe('0');
    db.exec('ROLLBACK'); log.tick(); expect(records).toHaveLength(0);
    event(db, 1); log.tick();
    expect(records).toHaveLength(1);
    const firstId = records[0]!.eventId;
    expect(firstId).toMatch(/^runobs_v1_/);
    log.close(); db.close(); db = new Database(path); log = observe(db, box.path, records);
    log.tick(); expect(records).toHaveLength(1);
    event(db, 2); log.tick(); expect(records).toHaveLength(2);
    expect(readFileSync(join(box.path, 'logs', 'batches', '.cursor'), 'utf8')).toBe('2');
    // Explicit diagnostic replay preserves logical identity and never writes business rows.
    log.close(); writeFileSync(join(box.path, 'logs', 'batches', '.cursor'), '0');
    log = observe(db, box.path, records); const before = db.prepare('SELECT total_changes() value').get();
    log.tick(); expect(records[2]!.eventId).toBe(firstId); expect(db.prepare('SELECT total_changes() value').get()).toEqual(before);
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:bad-row-cursor-failure] advances memory past one bad event and a failed cursor write while keeping independent outputs available', () => {
  const box = createTempSandbox('progress-cursor-fault-');
  const db = progressFactsDatabase();
  const records: StructuredLogRecord[] = [];
  let failures = 0;
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path,
    logger: createStructuredLogger({ sink: { write(record) { records.push(record); } } }),
    onError() { failures++; }, onGap() { throw Error('diagnostic callback failure'); } });
  try {
    log.tick();
    const cursorPath = join(box.path, 'logs', 'batches', '.cursor');
    const target = join(box.path, 'cursor-target'); writeFileSync(target, 'private');
    // saveCursor refuses the symlink even though the old cursor is already in memory.
    unlinkSync(cursorPath); symlinkSync(target, cursorPath);
    event(db, 1, 'invalid JSON'); event(db, 2); event(db, 3, '{}', 'old', 'new-attempt'); event(db, 4);
    log.tick();
    expect(records.map(record => record.sequence)).toEqual([2, 4]);
    expect(log.diagnostics().cursor).toBe(4);
    expect(log.diagnostics().gaps).toEqual(expect.arrayContaining(['progress_event_unavailable', 'progress_identity_mismatch', 'progress_cursor_unavailable']));
    expect(failures).toBeLessThanOrEqual(2);
    expect(readFileSync(target, 'utf8')).toBe('private');
    expect(readFileSync(join(box.path, 'logs', 'batches', 'batch-old.log'), 'utf8')).toContain('event=4');
    log.tick(); expect(records).toHaveLength(2);
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('[case:notification-restart] projects persisted receipt attempts through the frozen source and resumes its independent cursor after restart', () => {
  const box = createTempSandbox('progress-notification-');
  const path = join(box.path, 'facts.sqlite');
  let db = progressFactsDatabase(path);
  db.exec(`CREATE TABLE notification_deliveries(id TEXT PRIMARY KEY,project_id TEXT,event_id TEXT);
    CREATE TABLE notification_delivery_results(id TEXT PRIMARY KEY,project_id TEXT,delivery_id TEXT,attempt INTEGER,outcome TEXT,receipt TEXT,occurred_at INTEGER);`);
  const records: StructuredLogRecord[] = [];
  let log = observe(db, box.path, records);
  try {
    log.tick(); event(db, 1);
    db.exec("INSERT INTO notification_deliveries VALUES ('delivery','p','event-1'); INSERT INTO notification_delivery_results VALUES ('result-1','p','delivery',1,'failed',NULL,4000)");
    log.tick();
    expect(records).toContainEqual(expect.objectContaining({ event: 'execution.progress.notification_delivery_finished', runId: 'old', attemptId: 'old-attempt', operationId: 'delivery', status: 'failed' }));
    db.exec("INSERT INTO notification_delivery_results VALUES ('result-2','p','delivery',2,'succeeded','{}',5000)");
    log.tick();
    const delivered = records.filter(record => record.event === 'execution.progress.notification_delivered');
    expect(delivered).toHaveLength(1); expect(delivered[0]!.runId).toBe('old');
    log.close(); db.close(); db = new Database(path); log = observe(db, box.path, records);
    const before = records.length; log.tick(); expect(records).toHaveLength(before);
    expect(JSON.parse(readFileSync(join(box.path, 'logs', 'batches', '.notification-cursor.json'), 'utf8'))).toMatchObject({ resultId: 'result-2' });
    // Simulate an auxiliary checkpoint copied from a different physical row layout.
    log.close(); writeFileSync(join(box.path, 'logs', 'batches', '.notification-cursor.json'), JSON.stringify({ schemaVersion: 1, rowid: 2, resultId: 'wrong-anchor' }));
    log = observe(db, box.path, records); log.tick();
    expect(log.diagnostics().gaps).toContain('progress_notification_cursor_drift');
    expect(records.filter(record => record.eventId === delivered[0]!.eventId)).toHaveLength(2);
  } finally { log.close(); db.close(); box.cleanup(); }
});
