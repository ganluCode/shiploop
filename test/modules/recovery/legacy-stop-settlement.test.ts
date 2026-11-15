import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createExecutionStopControl } from '../../../packages/core/src/application/execution-stop-control.ts';
import { createSqliteAttemptAccess } from '../../../packages/core/src/adapters/sqlite/attempt-store.ts';
import { openBudgetFixture, NOW } from '../../helpers/p03-3/budget-fixture.ts';
import { toPublicExecutionControlStopOperation } from '../../../packages/core/src/ports/execution-control-query.ts';

it.each([null, false, true])('rechecks only legacy stopped records with missing proof (%s)', async confirmed => {
  const f = await openBudgetFixture();
  try {
    const ids = await f.start();
    const db = f.session.database;
    db.prepare("UPDATE runs SET status='cancelled'").run();
    db.prepare("UPDATE execution_batches SET status='cancelled'").run();
    db.prepare(`INSERT INTO execution_stop_operations
      (id,created_at,project_id,updated_at,command_id,target_kind,target_id,batch_id,reason,status,requested_at,settled_at,stop_confirmed)
      VALUES ('legacy-stop',?,?,?,'old-command','batch',?,?,'user_cancel','stopped',?,?,?)`)
      .run(NOW,f.projectId,NOW,ids.batchId,ids.batchId,NOW,NOW,confirmed === null ? null : Number(confirmed));
    let published = 0;
    expect(toPublicExecutionControlStopOperation(f.atomic.getExecutionStopOperation(f.projectId,'legacy-stop')!))
      .toHaveProperty('revision',1);
    const closePhase = () => f.services.commands.submit(f.owner, f.envelope('phase.close', {phaseId:'phase-1'}, {
      scope:f.scope,expectedRevision:(db.prepare("SELECT revision FROM phases WHERE id='phase-1'").get() as {revision:number}).revision,
      commandId:randomUUID() }));
    if (confirmed===null) expect(await closePhase()).toMatchObject({status:'rejected',error:{details:{reason:'phase_execution_active'}}});
    const stop = createExecutionStopControl({ atomic:f.atomic,
      attempts:createSqliteAttemptAccess(f.session),
      resources:{read:()=>({leases:[]}) as never,quarantineInTransaction:()=>{throw new Error('unexpected quarantine');}},
      stopRuntime:async()=>{throw new Error('no Runtime should be launched');},
      verifiers:{stop:async()=>[]} as never,
      publishEvidence:async()=>{published++;return 'fresh-stop-evidence';},nowUtcMs:()=>NOW+1 });
    const result=await stop.stop({projectId:f.projectId,stopOperationId:'legacy-stop'});
    if(confirmed===null) {
      expect(result).toMatchObject({stopConfirmed:true,operationStatus:'stopped'});
      expect(f.atomic.getExecutionStopOperation(f.projectId,'legacy-stop')).toMatchObject({
        stopConfirmed:true,evidenceRef:'fresh-stop-evidence',checkedAtUtcMs:NOW+1});
      expect(await stop.stop({projectId:f.projectId,stopOperationId:'legacy-stop'})).toBeNull();
      expect(published).toBe(1);
      expect(await closePhase()).toMatchObject({status:'completed',result:{phase:{status:'closed'}}});
    } else {
      expect(result).toBeNull();
      expect(published).toBe(0);
    }
  } finally {f.close();}
});
