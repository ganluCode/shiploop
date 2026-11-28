import { it, expect } from 'vitest';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import { progressFactsDatabase } from '../../helpers/progress-facts-fixture.ts';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

it('observes committed Run entry and a later confirmed pause, without treating queue or pause request as completion', () => {
  const box = createTempSandbox('p09-run-entry-'), db = progressFactsDatabase(), records: StructuredLogRecord[] = [];
  db.exec("ALTER TABLE runs ADD COLUMN started_at INTEGER; UPDATE runs SET status='queued' WHERE id='new'; INSERT INTO sessions VALUES ('session-1','p','new-attempt','started',3000,NULL)");
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path,
    logger: createStructuredLogger({ sink: { write: record => { records.push(record); } } }), nowUtcMs: () => 4000 });
  try {
    log.tick();
    expect(records.some(r => r.event === 'execution.progress.run_started')).toBe(false);
    db.exec("UPDATE runs SET status='running', started_at=3000 WHERE id='new'");
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'session-start', 'p', 'work.session.updated', 'session', 'session-1', 'new', 'new-attempt', 'runtime', '{"status":"started"}', 3000);
    log.tick();
    expect(records.filter(r => r.event === 'execution.progress.run_started')).toHaveLength(1);
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(2, 'pause-request', 'p', 'execution.run.paused', 'run', 'new', null, null, null, '{}', 3100);
    db.exec("UPDATE runs SET status='pausing' WHERE id='new'");
    log.tick();
    expect(records.some(r => r.event === 'execution.progress.run_paused')).toBe(false);
    db.exec("UPDATE runs SET status='paused', reason='user_pause' WHERE id='new'");
    log.tick();
    expect(records.find(r => r.event === 'execution.progress.run_paused')).toMatchObject({ runId:'new', status:'paused' });
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(3, 'resume-request', 'p', 'execution.run.resumed', 'run', 'new', null, null, null, '{}', 3200);
    db.exec("UPDATE runs SET status='queued', reason=NULL WHERE id='new'");
    log.tick();
    expect(records.some(r => r.event === 'execution.progress.run_resumed')).toBe(false);
    db.exec("INSERT INTO sessions VALUES ('session-2','p','new-attempt','started',3300,NULL); UPDATE runs SET status='running' WHERE id='new'");
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(4, 'session-restart', 'p', 'work.session.updated', 'session', 'session-2', 'new', 'new-attempt', 'runtime', '{"status":"started"}', 3300);
    log.tick();
    expect(records.filter(r => r.event === 'execution.progress.run_resumed')).toHaveLength(1);
    expect(records.filter(r => r.event === 'execution.progress.run_started')).toHaveLength(1);
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('observes resumed execution without requiring a new Work Session', () => {
  const box = createTempSandbox('p09-resume-finalization-'), db = progressFactsDatabase(), records: StructuredLogRecord[] = [];
  db.exec("UPDATE runs SET status='paused', reason='user_pause' WHERE id='new'");
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path,
    logger: createStructuredLogger({ sink: { write: record => { records.push(record); } } }), nowUtcMs: () => 4000 });
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'resume-request', 'p', 'execution.run.resumed', 'run', 'new', null, null, null, '{}', 3100);
    db.exec("UPDATE runs SET status='queued', reason=NULL WHERE id='new'");
    log.tick();
    expect(records.some(record => record.event === 'execution.progress.run_resumed')).toBe(false);
    db.exec("UPDATE runs SET status='running' WHERE id='new'");
    log.tick();
    expect(records.filter(record => record.event === 'execution.progress.run_resumed')).toHaveLength(1);
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('does not observe rolled-back starts and logging failures cannot change committed state', () => {
  const box = createTempSandbox('p09-run-rollback-'), db = progressFactsDatabase(), records: StructuredLogRecord[] = [];
  db.exec("ALTER TABLE runs ADD COLUMN started_at INTEGER; UPDATE runs SET status='queued' WHERE id='new'; INSERT INTO sessions VALUES ('session-1','p','new-attempt','started',3000,NULL)");
  let failing = false;
  const logger = { child() { return this; }, log(_level: any, event: string, fields: any) {
    if (failing) throw new Error('sink unavailable');
    records.push({ event, ...fields } as StructuredLogRecord);
  } };
  const log = createExecutionProgressLog({ session: { database: db } as any, dataRoot: box.path, logger, nowUtcMs: () => 4000 });
  try {
    log.tick();
    expect(() => db.transaction(() => {
      db.exec("UPDATE runs SET status='running', started_at=3000 WHERE id='new'");
      db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'rolled-back', 'p', 'work.session.updated', 'session', 'session-1', 'new', 'new-attempt', 'runtime', '{"status":"started"}', 3000);
      log.tick();
      throw new Error('rollback');
    })()).toThrow('rollback');
    log.tick();
    expect(records.some(r => r.event === 'execution.progress.run_started')).toBe(false);
    expect(db.prepare("SELECT status,started_at FROM runs WHERE id='new'").get()).toEqual({ status:'queued', started_at:null });
    db.exec("UPDATE runs SET status='running', started_at=3000 WHERE id='new'");
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1, 'committed', 'p', 'work.session.updated', 'session', 'session-1', 'new', 'new-attempt', 'runtime', '{"status":"started"}', 3000);
    failing = true;
    expect(() => log.tick()).not.toThrow();
    expect(db.prepare("SELECT status,started_at FROM runs WHERE id='new'").get()).toEqual({ status:'running', started_at:3000 });
  } finally { log.close(); db.close(); box.cleanup(); }
});
