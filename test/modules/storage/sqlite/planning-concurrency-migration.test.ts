import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SQLITE_MIGRATIONS } from '../../../../packages/core/src/adapters/sqlite/migrations.ts';
import { migrateSqliteStorage } from '../../../../packages/core/src/adapters/sqlite/migrator.ts';
import { openSqliteStorageSession } from '../../../../packages/core/src/adapters/sqlite/session.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';

it('v88 preserves historical Batches, permits independent Planners and keeps coding Phase exclusivity', async () => {
  const box = createTempSandbox('planning-v88-');
  const session = openSqliteStorageSession({ path: join(box.path, 'core.sqlite') });
  try {
    await migrateSqliteStorage(session, { migrations: SQLITE_MIGRATIONS.slice(0, 87) });
    const db = session.database;
    db.exec("INSERT INTO projects(id,created_at,updated_at,display_name) VALUES('p',1,1,'project');");
    db.exec("INSERT INTO phases(id,created_at,updated_at,project_id,title) VALUES('phase',1,1,'p','Phase');");
    db.exec("INSERT INTO features(id,created_at,updated_at,project_id,phase_id,title,source_refs) VALUES('f',1,1,'p','phase','Feature','[]');");
    const insert = db.prepare(`INSERT INTO execution_batches
      (id,created_at,updated_at,project_id,phase_id,feature_id,scope_snapshot,config_snapshot,status,budget_revision,budget_snapshot,deadline_at,runs_created)
      VALUES(?,1,1,'p','phase','f',?,?,'queued',1,?,999999,1)`);
    const budget = JSON.stringify({ schemaVersion: 1, batch: { maxRuns: 1, maxTotalAttempts: 1,
      maxRuntimeStarts: 1, maxNoProgressRuns: 1, deadlineUtcMs: 999999 }, run: { maxAttemptsPerRun: 1, runTimeLimitMs: 1000 } });
    const add = (id: string, planner: boolean) => insert.run(id, JSON.stringify({ schemaVersion: 1, featureIds: ['f'] }),
      JSON.stringify({ schemaVersion: 1, ...(planner ? { planning: { schemaVersion: 1 } } : {}) }), budget);
    add('old-code', false);
    const before = db.prepare('SELECT * FROM execution_batches').all();
    expect(() => add('plan-before', true)).toThrow(/UNIQUE/);
    await migrateSqliteStorage(session);
    expect(db.prepare('SELECT * FROM execution_batches').all()).toEqual(before);
    add('plan-a', true);
    add('plan-b', true);
    expect(() => add('second-code', false)).toThrow(/UNIQUE/);
    await migrateSqliteStorage(session);
    expect(db.prepare('SELECT count(*) AS n FROM execution_batches').get()).toEqual({ n: 3 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally { session.close(); box.cleanup(); }
});
