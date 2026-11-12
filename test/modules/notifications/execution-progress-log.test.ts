import Database from 'better-sqlite3';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { createProgressLogWriter } from '../../../packages/core/src/adapters/fs/execution-progress-log.ts';

it('logs committed nodes and active heartbeats without reading message bodies, and replays from a checkpoint', () => {
  const box = createTempSandbox('execution-progress-');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE state_events(sequence INTEGER,id TEXT,project_id TEXT,event_type TEXT,aggregate_type TEXT,aggregate_id TEXT,
    run_id TEXT,attempt_id TEXT,execution_stage TEXT,payload TEXT,occurred_at INTEGER);
    CREATE TABLE projects(id TEXT,display_name TEXT); CREATE TABLE phases(id TEXT,project_id TEXT,title TEXT);
    CREATE TABLE features(id TEXT,project_id TEXT,phase_id TEXT,title TEXT);
    CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,title TEXT,kind TEXT,status TEXT);
    CREATE TABLE entity_display_codes(project_id TEXT,entity_kind TEXT,entity_id TEXT,code TEXT);
    CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,reason TEXT,created_at INTEGER);
    CREATE TABLE attempts(id TEXT,project_id TEXT,run_id TEXT,task_id TEXT,status TEXT,execution_stage TEXT,session_id TEXT,created_at INTEGER);
    CREATE TABLE sessions(id TEXT,status TEXT,started_at INTEGER,recording_watermark INTEGER);
    CREATE TABLE session_messages(session_id TEXT,sequence INTEGER,kind TEXT,recorded_at INTEGER);
    CREATE TABLE workspace_leases(owner_id TEXT,state TEXT);
    INSERT INTO projects VALUES ('p','Example'); INSERT INTO phases VALUES ('ph','p','Phase');
    INSERT INTO features VALUES ('f','p','ph','Feature'); INSERT INTO tasks VALUES ('t','p','f','Task','coding','running');
    INSERT INTO entity_display_codes VALUES ('p','feature','f','P01-F02'),('p','task','t','P01-F02-T004');
    INSERT INTO runs VALUES ('run-1','p','f','running',NULL,1000);
    INSERT INTO attempts VALUES ('a','p','run-1','t','executing','runtime','s',1000);
    INSERT INTO sessions VALUES ('s','started',1000,7); INSERT INTO session_messages VALUES ('s',7,'tool_started',2000);
    INSERT INTO workspace_leases VALUES ('a','held');`);
  let now = 3000;
  const session = { database: db } as any;
  const make = () => createExecutionProgressLog({ session, dataRoot: box.path, nowUtcMs: () => now });
  let log = make();
  try {
    log.tick();
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(1,'event-1','p','work.session.updated','session','s',
      'run-1','a','runtime',JSON.stringify({schemaVersion:1,status:'started',executionStage:'runtime',secret:'NEVER_PRINT_BODY'}),3000);
    log.tick();
    const file = join(box.path,'logs','runs','run-1.log');
    const text = readFileSync(file,'utf8');
    expect(text).toContain('P01-F02-T004');
    expect(text).toContain('Session started');
    expect(text).not.toContain('NEVER_PRINT_BODY');
    log.close(); log = make(); log.tick();
    expect(readFileSync(file,'utf8').split('event=1').length-1).toBe(1);
    now += 30_000; log.tick();
    expect(readFileSync(file,'utf8')).toContain('heartbeat');
    expect(readFileSync(file,'utf8')).toContain('tool_started');
    expect(readFileSync(file,'utf8')).toContain('liveness=unprobed');
    db.exec("UPDATE attempts SET status='succeeded'; UPDATE runs SET status='succeeded'");
    const before = readFileSync(file,'utf8'); now += 30_000; log.tick();
    expect(readFileSync(file,'utf8')).toBe(before);
  } finally { log.close(); db.close(); box.cleanup(); }
});

it('rotates bounded logs and refuses paths through symlinks or traversal', () => {
  const box=createTempSandbox('progress-writer-');
  try {
    const writer=createProgressLogWriter(box.path, { maxBytes: 100 });
    for(let i=0;i<10;i++) writer.append('run-1', `${i} ${'x'.repeat(60)}`);
    expect(readdirSync(join(box.path,'logs','runs')).sort()).toEqual(['run-1.log','run-1.log.1','run-1.log.2']);
    expect(() => writer.append('../escape','x')).toThrow();
    mkdirSync(join(box.path,'outside')); symlinkSync(join(box.path,'outside'),join(box.path,'logs','runs','evil.log'));
    expect(() => writer.append('evil','x')).toThrow();
  }finally{box.cleanup();}
});
