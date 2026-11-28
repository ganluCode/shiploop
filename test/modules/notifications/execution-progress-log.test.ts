import Database from 'better-sqlite3';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createProgressLogWriter } from '../../../packages/core/src/adapters/fs/execution-progress-log.ts';
import { createStructuredLogger } from '../../../packages/core/src/application/structured-log.ts';
import type { StructuredLogRecord } from '../../../packages/core/src/ports/structured-log.ts';

it('logs committed nodes and active heartbeats without reading message bodies, and replays from a checkpoint', () => {
  const box = createTempSandbox('execution-progress-');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE state_events(sequence INTEGER,id TEXT,project_id TEXT,event_type TEXT,aggregate_type TEXT,aggregate_id TEXT,
    run_id TEXT,attempt_id TEXT,execution_stage TEXT,payload TEXT,occurred_at INTEGER);
    CREATE TABLE projects(id TEXT,display_name TEXT); CREATE TABLE phases(id TEXT,project_id TEXT,title TEXT);
    CREATE TABLE features(id TEXT,project_id TEXT,phase_id TEXT,title TEXT);
    CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,title TEXT,kind TEXT,status TEXT);
    CREATE TABLE entity_display_codes(project_id TEXT,entity_kind TEXT,entity_id TEXT,code TEXT);
    CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,reason TEXT,created_at INTEGER,batch_id TEXT);
    CREATE TABLE attempts(id TEXT,project_id TEXT,run_id TEXT,task_id TEXT,status TEXT,execution_stage TEXT,session_id TEXT,created_at INTEGER,feature_id TEXT);
    CREATE TABLE sessions(id TEXT,status TEXT,started_at INTEGER,recording_watermark INTEGER,project_id TEXT,attempt_id TEXT);
    CREATE TABLE session_messages(session_id TEXT,sequence INTEGER,kind TEXT,recorded_at INTEGER);
    CREATE TABLE workspace_leases(owner_id TEXT,state TEXT);
    INSERT INTO projects VALUES ('p','Example'); INSERT INTO phases VALUES ('ph','p','Phase');
    INSERT INTO features VALUES ('f','p','ph','Feature'); INSERT INTO tasks VALUES ('t','p','f','Task','coding','running');
    INSERT INTO entity_display_codes VALUES ('p','feature','f','P01-F02'),('p','task','t','P01-F02-T004');
    INSERT INTO runs VALUES ('run-1','p','f','running',NULL,1000,'batch-1');
    INSERT INTO attempts VALUES ('a','p','run-1','t','executing','runtime','s',1000,'f');
    INSERT INTO sessions VALUES ('s','started',1000,7,'p','a'); INSERT INTO session_messages VALUES ('s',7,'tool_started',2000);
    INSERT INTO workspace_leases VALUES ('a','held');`);
  db.exec(`ALTER TABLE attempts ADD COLUMN error_kind TEXT; ALTER TABLE attempts ADD COLUMN duration_ms INTEGER;
    ALTER TABLE attempts ADD COLUMN usage_summary TEXT;
    UPDATE attempts SET error_kind='runtime_error',duration_ms=1500,usage_summary='{"schemaVersion":1,"inputTokens":12,"outputTokens":3,"costMicros":null,"currency":null}' WHERE id='a'`);
  let now = 3000;
  const records: StructuredLogRecord[] = [];
  const logger = createStructuredLogger({ sink: { write: record => { records.push(record); } } });
  const session = { database: db } as any;
  const make = () => createExecutionProgressLog({ session, dataRoot: box.path, nowUtcMs: () => now, logger });
  let log = make();
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1,'event-1','p','work.session.updated','session','s',
      'run-1','a','runtime',JSON.stringify({schemaVersion:1,status:'started',executionStage:'runtime',secret:'NEVER_PRINT_BODY'}),3000);
    log.tick();
    const file = join(box.path,'logs','batches','batch-1.log');
    const text = readFileSync(file,'utf8');
    expect(text).toContain('P01-F02-T004');
    expect(text).toContain('Session started');
    expect(records).toContainEqual(expect.objectContaining({ event: 'execution.progress.session_started', phaseId: 'ph',
      runId: 'run-1', taskId: 't', attemptId: 'a', sessionId: 's', errorCode: 'runtime_error', durationMs: 1500,
      tokens: expect.objectContaining({ input: expect.objectContaining({ value: 12 }), output: expect.objectContaining({ value: 3 }) }) }));
    expect(text).not.toContain('NEVER_PRINT_BODY');
    const batchFile = file;
    expect(readFileSync(batchFile,'utf8')).toContain('Session started');
    expect(readFileSync(batchFile,'utf8')).toContain('runId=run-1');
    expect(readFileSync(batchFile,'utf8')).not.toContain('NEVER_PRINT_BODY');
    log.close(); log = make(); log.tick();
    expect(readFileSync(file,'utf8').split('event=1').length-1).toBe(1);
    expect(readFileSync(batchFile,'utf8').split('event=1').length-1).toBe(1);
    now += 30_000; log.tick();
    expect(readFileSync(file,'utf8')).toContain('heartbeat');
    expect(readFileSync(file,'utf8')).toContain('tool_started');
    expect(readFileSync(file,'utf8')).toContain('liveness=unprobed');
    db.exec("UPDATE attempts SET status='succeeded'; UPDATE runs SET status='succeeded'");
    const before = readFileSync(file,'utf8'); now += 30_000; log.tick();
    expect(readFileSync(file,'utf8')).toBe(before);
    db.exec(`INSERT INTO features VALUES ('f-next','p','ph','Next feature');
      INSERT INTO entity_display_codes VALUES ('p','feature','f-next','P01-F03');
      INSERT INTO runs VALUES ('run-2','p','f-next','queued',NULL,4000,'batch-1');
      INSERT INTO runs VALUES ('run-3','p','f-next','queued',NULL,5000,'batch-2');`);
    log.tick();
    expect(readFileSync(batchFile,'utf8')).toContain('P01-F03');
    expect(readFileSync(batchFile,'utf8')).toContain('runId=run-2');
    expect(readFileSync(batchFile,'utf8')).not.toContain('runId=run-3');
    expect(readFileSync(join(box.path,'logs','batches','batch-2.log'),'utf8')).toContain('runId=run-3');
    expect(existsSync(join(box.path,'logs','runs'))).toBe(false);
    const mirrored: StructuredLogRecord[] = [];
    const mirrorLogger = createStructuredLogger({ sink: { write: record => { mirrored.push(record); } } });
    const diskLog = createExecutionProgressLog({ session, dataRoot: box.path, nowUtcMs: () => now, mirrorLogger });
    try {
      diskLog.tick();
      expect(mirrored).toContainEqual(expect.objectContaining({ event: 'execution.progress.run_state', batchId: 'batch-1', runId: 'run-2' }));
      const json = JSON.parse(readFileSync(join(box.path,'logs','batches','batch-1.jsonl'),'utf8').split('\n')[0]!);
      expect(json).toMatchObject({ event: 'execution.progress.run_state', batchId: 'batch-1', runId: 'run-2' });
    } finally { diskLog.close(); }
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('rotates bounded logs and refuses paths through symlinks or traversal', () => {
  const box=createTempSandbox('progress-writer-');
  try {
    const writer=createProgressLogWriter(box.path, { maxBytes: 100 });
    for(let i=0;i<10;i++) writer.appendBatch('batch-1', `${i} ${'x'.repeat(60)}`);
    expect(readdirSync(join(box.path,'logs','batches')).sort()).toEqual(['batch-1.log','batch-1.log.1','batch-1.log.2']);
    expect(() => writer.appendBatch('../escape','x')).toThrow();
    mkdirSync(join(box.path,'outside'));
    symlinkSync(join(box.path,'outside'),join(box.path,'logs','batches','evil.log'));
    expect(() => writer.appendBatch('evil','x')).toThrow();
  }finally{box.cleanup();}
});

it('continues the legacy cursor without writing Run logs or changing old files', () => {
  const box=createTempSandbox('progress-cursor-');
  try {
    const legacy=join(box.path,'logs','runs');
    mkdirSync(legacy,{recursive:true});
    writeFileSync(join(legacy,'.cursor'),'42');
    writeFileSync(join(legacy,'old-run.log'),'historical log');
    const writer=createProgressLogWriter(box.path);
    expect(writer.readCursor()).toBe(42);
    writer.saveCursor(43);
    expect(writer.readCursor()).toBe(43);
    expect(readFileSync(join(box.path,'logs','batches','.cursor'),'utf8')).toBe('43');
    expect(readFileSync(join(legacy,'.cursor'),'utf8')).toBe('42');
    expect(readFileSync(join(legacy,'old-run.log'),'utf8')).toBe('historical log');
  }finally{box.cleanup();}
});
