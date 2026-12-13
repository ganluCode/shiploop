import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { suppressAutomaticRetryFailure } from '../../../packages/core/src/adapters/sqlite/notification-retry.ts';

it('suppresses only a code failure that can still retry in an active Run', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE attempts(id TEXT,project_id TEXT,task_id TEXT,run_id TEXT,error_kind TEXT);
      CREATE TABLE tasks(id TEXT,project_id TEXT,code_attempts_used INTEGER,execution_config TEXT);
      CREATE TABLE runs(id TEXT,project_id TEXT,status TEXT,reason TEXT);
      CREATE TABLE workspace_leases(owner_id TEXT,project_id TEXT,state TEXT);
      INSERT INTO attempts VALUES ('attempt','project','task','run','code_failure');
      INSERT INTO tasks VALUES ('task','project',1,'{}');
      INSERT INTO runs VALUES ('run','project','running',NULL);`);
    const summary = { kind: 'task_terminal', status: 'failed', taskId: 'task', runId: 'run', attemptId: 'attempt' };
    expect(suppressAutomaticRetryFailure(db, 'project', summary)).toBe(true);
    db.exec('UPDATE tasks SET code_attempts_used=5');
    expect(suppressAutomaticRetryFailure(db, 'project', summary)).toBe(false);
    db.exec("UPDATE tasks SET code_attempts_used=1; UPDATE runs SET status='paused',reason='code_failure'");
    expect(suppressAutomaticRetryFailure(db, 'project', summary)).toBe(false);
    db.exec("UPDATE runs SET status='running'; UPDATE attempts SET error_kind='non_code_failure'");
    expect(suppressAutomaticRetryFailure(db, 'project', summary)).toBe(false);
    expect(suppressAutomaticRetryFailure(db, 'project', { ...summary, status: 'passed' })).toBe(false);
    expect(suppressAutomaticRetryFailure(db, 'other', summary)).toBe(false);
    expect(suppressAutomaticRetryFailure(db, 'project', { kind: 'run_paused' })).toBe(false);
    db.exec("UPDATE runs SET status='paused',reason='code_failure'; UPDATE attempts SET error_kind='code_failure';");
    expect(suppressAutomaticRetryFailure(db, 'project', { kind: 'run_paused', runId: 'run' })).toBe(true);
    db.exec("INSERT INTO workspace_leases VALUES ('attempt','project','quarantined')");
    expect(suppressAutomaticRetryFailure(db, 'project', { kind: 'run_paused', runId: 'run' })).toBe(false);
  } finally { db.close(); }
});
