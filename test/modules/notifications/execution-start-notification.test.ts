import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { deriveSessionStartNotification } from '../../../packages/core/src/adapters/sqlite/notification-session-start.ts';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createSqliteWorkSessionStore } from '../../../packages/core/src/adapters/sqlite/work-session-store.ts';
import { createSqliteNotificationDeliveryStore } from '../../../packages/core/src/adapters/sqlite/notification-delivery-store.ts';
import { createExecutionProgressLog } from '../../../packages/core/src/adapters/sqlite/execution-progress.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSqliteNotificationQueryStore } from '../../../packages/core/src/adapters/sqlite/notification-query-store.ts';
import { toPublicNotificationDeliveryRecord } from '../../../packages/core/src/ports/notification-query.ts';

it('projects a real Session start once through the durable outbox, with ready-Host progress lifecycle', async () => {
  const f=await openBindingFixture();
  const clock=()=>BINDING_NOW+1000;
  const log=createExecutionProgressLog({session:f.session,dataRoot:f.box.dataRoot,nowUtcMs:clock,
    onError:()=>{throw new Error('log failed');}});
  try {
    const bound=f.claimAndLaunch('t-1');
    const a=bound.receipt.attempt;
    const sessionId='start-notify-session';
    const identity={projectId:f.projectId,attemptId:a.id,owner:a.owner,hostInstanceId:a.hostInstanceId,executionVersion:a.executionVersion,sessionId};
    const sessions=createSqliteWorkSessionStore(f.session,{nowUtcMs:clock});
    const outbox=createSqliteNotificationDeliveryStore({session:f.session,nowUtcMs:clock});
    const created=sessions.createWorkSession({...identity,purpose:'work',runtime:'fake',adapterVersion:'test'});
    outbox.projectNotificationBatch({channelId:'local-results',batchSize:500});
    const count=()=>f.session.database.prepare('SELECT count(*) n FROM notification_deliveries').get() as {n:number};
    expect(count().n).toBe(0);
    log.start();
    sessions.applyWorkSessionProgress({...identity,expectedRevision:created.session.revision,kind:'started'});
    const batch=outbox.projectNotificationBatch({channelId:'local-results',batchSize:500});
    expect(batch.createdDeliveries).toHaveLength(1);
    expect(batch.createdDeliveries[0]?.summary).toMatchObject({kind:'task_started',runStarted:true,taskId:'t-1',runId:f.runId});
    const detail=createSqliteNotificationQueryStore(f.session).readNotificationDelivery(f.projectId,batch.createdDeliveries[0]!.deliveryId)!;
    expect(toPublicNotificationDeliveryRecord(detail,'notifications.get')).toMatchObject({entity:{kind:'task',id:'t-1'}});
    log.tick();
    const run=f.session.database.prepare('SELECT batch_id FROM runs WHERE id=?').get(f.runId) as {batch_id:string};
    const progress=readFileSync(join(f.box.dataRoot,'logs','batches',`${run.batch_id}.log`),'utf8');
    expect(progress).toContain('Session started');
    expect(progress).toContain(`runId=${f.runId}`);
    outbox.projectNotificationBatch({channelId:'local-results',batchSize:500});
    expect(count().n).toBe(1);
  }finally{log.close();f.close();}
});

it('only notifies committed started sessions and identifies the first start in a Run', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE sessions(id TEXT,project_id TEXT,attempt_id TEXT,runtime TEXT DEFAULT 'fake');
    CREATE TABLE attempts(id TEXT,project_id TEXT,run_id TEXT,task_id TEXT);
    CREATE TABLE state_events(sequence INTEGER,event_type TEXT,run_id TEXT,payload TEXT,aggregate_type TEXT,aggregate_id TEXT);
    INSERT INTO sessions(id,project_id,attempt_id) VALUES ('s','p','a'); INSERT INTO attempts VALUES ('a','p','r','t');`);
  const row = { project_id: 'p', aggregate_type: 'session', aggregate_id: 's', sequence: 2,
    payload: JSON.stringify({ schemaVersion: 1, status: 'reserved', executionStage: 'runtime' }) };
  try {
    expect(deriveSessionStartNotification(db, row)).toBeNull();
    for (const status of ['ended', 'stopped']) {
      row.payload = JSON.stringify({ schemaVersion: 1, status, executionStage: 'runtime' });
      expect(deriveSessionStartNotification(db, row)).toBeNull();
    }
    row.payload = JSON.stringify({ schemaVersion: 1, status: 'started', executionStage: 'runtime' });
    expect(deriveSessionStartNotification(db, row)).toMatchObject({ kind: 'task_started', runId: 'r', taskId: 't', attemptId: 'a', runStarted: true });
    db.prepare('INSERT INTO state_events VALUES (?,?,?,?,?,?)').run(1, 'work.session.updated', 'r', row.payload, 'session', 's');
    db.exec("INSERT INTO attempts VALUES ('retry','p','r','t'); INSERT INTO sessions(id,project_id,attempt_id) VALUES ('retry-session','p','retry')");
    expect(deriveSessionStartNotification(db, { ...row, aggregate_id: 'retry-session' })).toBeNull();
    expect(deriveSessionStartNotification(db, { ...row, sequence: 1 })).toMatchObject({ runStarted: true });
    db.exec("INSERT INTO attempts VALUES ('next','p','r','next-task'); INSERT INTO sessions(id,project_id,attempt_id) VALUES ('next-session','p','next')");
    expect(deriveSessionStartNotification(db, { ...row, aggregate_id: 'next-session' }))
      .toMatchObject({ taskId: 'next-task', runStarted: false });
    db.exec("INSERT INTO attempts VALUES ('new-run','p','r2','t'); INSERT INTO sessions(id,project_id,attempt_id) VALUES ('new-session','p','new-run')");
    expect(deriveSessionStartNotification(db, { ...row, aggregate_id: 'new-session' }))
      .toMatchObject({ taskId: 't', runId: 'r2', runStarted: true });
    expect(deriveSessionStartNotification(db, { ...row, project_id: 'other' })).toBeNull();
    expect(() => deriveSessionStartNotification(db, { ...row, payload: '{broken' })).toThrow();
  } finally { db.close(); }
});
