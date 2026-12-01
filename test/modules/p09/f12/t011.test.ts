import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { deriveSessionStartNotification } from '../../../../packages/core/src/adapters/sqlite/notification-session-start.ts';

 describe('Harness session notification projection', () => {
  it.each(['pi', 'codex', 'claude'])('correlates the committed %s session and suppresses replays and retries', runtime => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE sessions(id TEXT,project_id TEXT,attempt_id TEXT,runtime TEXT);
        CREATE TABLE attempts(id TEXT,project_id TEXT,run_id TEXT,task_id TEXT);
        CREATE TABLE state_events(sequence INTEGER,event_type TEXT,run_id TEXT,payload TEXT,aggregate_type TEXT,aggregate_id TEXT);
        INSERT INTO attempts VALUES ('a','p','r','t');`);
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run('s','p','a',runtime);
      const payload = (status: string) => JSON.stringify({ schemaVersion: 1, status, executionStage: 'runtime' });
      const row = { project_id: 'p', aggregate_type: 'session', aggregate_id: 's', sequence: 2, payload: payload('reserved') };
      expect(deriveSessionStartNotification(db, row)).toBeNull();
      const started = { ...row, payload: payload('started') };
      expect(deriveSessionStartNotification(db, started)).toMatchObject({ kind: 'task_started', runId: 'r', attemptId: 'a', sessionId: 's', runtime });
      db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?)').run(2,'work.session.updated','r',started.payload,'session','s');
      expect(deriveSessionStartNotification(db, { ...started, sequence: 3 })).toBeNull();
      db.exec("INSERT INTO attempts VALUES ('a2','p','r','t'); INSERT INTO sessions VALUES ('s2','p','a2','pi');");
      expect(deriveSessionStartNotification(db, { ...started, aggregate_id: 's2', sequence: 3 })).toBeNull();
    } finally { db.close(); }
  });
});
