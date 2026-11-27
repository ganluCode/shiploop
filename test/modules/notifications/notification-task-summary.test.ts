import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { enrichTaskNotification } from '../../../packages/core/src/adapters/sqlite/notification-task-summary.ts';
import { computeExecutionStrategyCopyDigest } from '../../../packages/core/src/ports/execution-input-prepare.ts';
import { computePlanningStrategyCopyDigest } from '../../../packages/core/src/ports/planning-input-prepare.ts';
import { SQLITE_MIGRATIONS } from '../../../packages/core/src/adapters/sqlite/migrations.ts';

it('projects Batch finalization identity before rendering the notification', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE integration_plans(project_id TEXT,id TEXT,batch_id TEXT,phase_id TEXT,strategy_summary TEXT);
      CREATE TABLE projects(id TEXT,display_name TEXT);
      CREATE TABLE phases(id TEXT,project_id TEXT,title TEXT);
      CREATE TABLE features(id TEXT,project_id TEXT,phase_id TEXT,title TEXT);
      CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,title TEXT,kind TEXT);
      CREATE TABLE entity_display_codes(project_id TEXT,entity_kind TEXT,entity_id TEXT,code TEXT);`);
    db.prepare('INSERT INTO integration_plans VALUES (?,?,?,?,?)').run('project','integration','batch','phase',JSON.stringify({finalizationCandidateId:'candidate'}));
    db.exec("INSERT INTO projects VALUES ('project','Project'); INSERT INTO phases VALUES ('phase','project','Phase'); INSERT INTO features VALUES ('feature','project','phase','Anchor')");
    expect(enrichTaskNotification(db, 'project', { kind: 'integration_status', integrationId: 'integration', successorFeatureId: 'feature' }, 1000))
      .toMatchObject({ notificationScope: 'batch', batchId: 'batch', phaseId: 'phase', candidateId: 'candidate', executionStage: 'batch_finalization', featureTitle: 'Anchor' });
    db.prepare('UPDATE integration_plans SET strategy_summary=?').run('{}');
    expect(enrichTaskNotification(db, 'project', { kind: 'integration_status', integrationId: 'integration', successorFeatureId: 'feature' }, 1000)).not.toHaveProperty('notificationScope');
  } finally { db.close(); }
});

it.each(['coding', 'planning'] as const)('reports frozen %s models for start and completion without mixing Runs', (kind) => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,display_name TEXT);
      CREATE TABLE phases(id TEXT,project_id TEXT,title TEXT,created_at INTEGER);
      CREATE TABLE features(id TEXT,project_id TEXT,phase_id TEXT,title TEXT,created_at INTEGER);
      CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,complexity TEXT,execution_config TEXT,config_source TEXT,config_source_key TEXT,
        title TEXT DEFAULT 'Task',kind TEXT DEFAULT 'coding',created_at INTEGER DEFAULT 1);
      CREATE TABLE attempts(id TEXT,project_id TEXT,task_id TEXT,run_id TEXT,number INTEGER,input_snapshot TEXT,host_instance_id TEXT,usage_summary TEXT,session_id TEXT);
      CREATE TABLE sessions(id TEXT,project_id TEXT,runtime TEXT,started_at INTEGER,ended_at INTEGER);
      CREATE TABLE recording_manifests(project_id TEXT,session_id TEXT,diagnostics TEXT,coverage TEXT,finalized INTEGER,version INTEGER);`);
    const config = { schemaVersion: 2, runtime: 'pi', provider: 'preferred', model: 'model' };
    const sourceKey = kind === 'planning' ? 'purposeStrategies.planner' : 'modelMap.medium';
    const computeDigest = kind === 'planning' ? computePlanningStrategyCopyDigest : computeExecutionStrategyCopyDigest;
    const snapshot = { ...(kind === 'planning' ? { purpose: 'planning' } : {}),
      digests: { strategyCopyDigest: computeDigest({ executionConfig: config,
        configSource: 'project_default', configSourceKey: sourceKey }) } };
    db.prepare('INSERT INTO projects VALUES (?,?)').run('project', 'Example');
    db.exec("INSERT INTO phases VALUES ('phase','project','Phase',1); INSERT INTO features VALUES ('feature','project','phase','Feature',1)");
    db.prepare('INSERT INTO tasks(id,project_id,feature_id,complexity,execution_config,config_source,config_source_key) VALUES (?,?,?,?,?,?,?)')
      .run('task', 'project', 'feature', kind === 'planning' ? null : 'medium', JSON.stringify(config), 'project_default', sourceKey);
    db.prepare('UPDATE tasks SET kind=? WHERE id=?').run(kind, 'task');
    // The project default can change after launch; the Task copy remains frozen.
    db.exec(`CREATE TABLE project_settings(payload TEXT);
      INSERT INTO project_settings VALUES ('{"planner":{"provider":"new","model":"default"}}');`);
    for (const migration of SQLITE_MIGRATIONS.filter(value => value.version === 69)) db.exec(migration.sql);
    const insert = (id: string, run: string, number: number, usage: object | null, body: object = snapshot) => {
      db.prepare('INSERT INTO attempts VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, 'project', 'task', run, number, JSON.stringify(body), 'host', usage === null ? null : JSON.stringify(usage), id);
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(id, 'project', 'pi', 1000, 2000);
    };
    insert('old', 'historical', 1, { inputTokens: 100000, outputTokens: 100000 });
    insert('first', 'current', 2, null);
    insert('final', 'current', 3, { inputTokens: 1000, outputTokens: 300,
      cacheReadTokens: 6000, cacheWriteTokens: 1000 }, {
      ...snapshot, runtimeFallback: { strategy: { provider: 'backup', model: 'model' } },
    });
    insert('future', 'current', 4, { inputTokens: 100000, outputTokens: 100000 });
    const started = { kind: 'task_started', taskId: 'task', runId: 'current', attemptId: 'first' };
    expect(enrichTaskNotification(db, 'project', started, 1000)).toMatchObject({ models: ['preferred/model'] });
    expect(enrichTaskNotification(db, 'project', { ...started, attemptId: 'final' }, 1000))
      .toMatchObject({ models: ['backup/model'] });
    db.prepare('INSERT INTO recording_manifests VALUES (?,?,?,?,?,?)')
      .run('project', 'final', JSON.stringify(['request_connection_failures:2']), 'complete', 1, 1);
    const result = enrichTaskNotification(db, 'project', { kind: 'task_terminal', taskId: 'task', runId: 'current', attemptId: 'final' }, 10000);
    expect(result).toMatchObject({ projectName: 'Example', complexity: kind === 'planning' ? null : 'medium', featureId: 'feature',
      featureCode: 'P01-F01', taskCode: kind === 'planning' ? 'P01-F01-PLAN' : 'P01-F01-T001', taskTitle: 'Task',
      models: ['preferred/model', 'backup/model'], durationMs: 2000, durationPartial: false,
      tokenUsage: { inputTokens: 8000, outputTokens: 300, cacheReadTokens: 6000, partial: true }, connectionFailures: 2, connectionFailuresPartial: true });
    db.prepare('UPDATE attempts SET usage_summary=? WHERE id=?').run(JSON.stringify({ inputTokens: 8000,
      outputTokens: 300, cacheReadTokens: 6000, cacheWriteTokens: 1000,
      cacheReadIncludedInInput: true, cacheWriteIncludedInInput: true }), 'final');
    expect(enrichTaskNotification(db, 'project', { kind: 'task_terminal', taskId: 'task', runId: 'current', attemptId: 'final' }, 10000))
      .toMatchObject({ tokenUsage: { inputTokens: 8000, outputTokens: 300, cacheReadTokens: 6000 } });
    const original = { kind: 'task_terminal', taskId: 'missing', runId: 'current', attemptId: 'final' };
    expect(enrichTaskNotification(db, 'project', original, 10000)).toBe(original);
    db.prepare('UPDATE tasks SET execution_config=? WHERE id=?').run(JSON.stringify({ ...config, model: 'changed' }), 'task');
    expect(enrichTaskNotification(db, 'project', started, 1000)).toMatchObject({ models: [] });
    expect(enrichTaskNotification(db, 'project', { ...started, kind: 'task_terminal' }, 10000))
      .toMatchObject({ models: [] });
    db.prepare('UPDATE attempts SET usage_summary=? WHERE id=?').run(JSON.stringify({ inputTokens: 2000,
      outputTokens: 700, cacheReadTokens: 2000, cacheWriteTokens: 0 }), 'first');
    expect(enrichTaskNotification(db, 'project', { kind: 'task_terminal', taskId: 'task', runId: 'current', attemptId: 'final' }, 10000))
      .toMatchObject({ tokenUsage: { inputTokens: 12000, outputTokens: 1000, cacheReadTokens: 8000, partial: false } });
  } finally { db.close(); }
});
