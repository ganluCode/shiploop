import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openBudgetFixture, NOW } from '../../../helpers/p03-3/budget-fixture.ts';
import { createExecutionPreviewService } from '../../../../packages/core/src/application/execution-preview.ts';
import { createExecutionStartService } from '../../../../packages/core/src/application/execution-start.ts';
import { createSqlitePlanAccess } from '../../../../packages/core/src/adapters/sqlite/plan-store.ts';
import { createRepositoryInspector } from '../../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createBaselineWorkspaceReader } from '../../../../packages/core/src/adapters/fs/baseline-workspace.ts';
import { TRUSTED_PROJECT_PERMISSIONS_READER } from '../../../../packages/core/src/ports/execution-input-prepare.ts';
import { readRunExecutionBaseline } from '../../../../packages/core/src/adapters/sqlite/run-execution-baseline.ts';

it.each(['ascending', 'descending', 'completed-predecessor'] as const)('[case:dag-authorize-one-visible-batch-%s] pending members are visible Runs in one approved Batch with no coding baseline, Attempt or worktree', async order => {
  const f = await openBudgetFixture();
  try {
    const db=f.session.database;
    const phase=db.prepare('SELECT revision FROM phases WHERE id=?').get('phase-1') as {revision:number};
    const imported=await f.submit('feature.plan.import',{phaseId:'phase-1',plan:{schemaVersion:1,
      feature:{title:'successor',description:null,labels:[],sourceRefs:[]},tasks:[{id:'successor-task',title:'successor',acceptance:{criteria:['ok']},dependsOn:[]}]}},
      {scope:f.scope,expectedRevision:phase.revision});
    expect(imported.status).toBe('completed');
    const successor=(imported as {result:{feature:{id:string}}}).result.feature.id;
    const feature=db.prepare('SELECT revision,plan_digest FROM features WHERE id=?').get(successor) as {revision:number;plan_digest:string};
    expect((await f.submit('feature.plan.decide',{featureId:successor,planDigest:feature.plan_digest,decision:'approve',reason:'fixed scope'},
      {scope:f.scope,expectedRevision:feature.revision})).status).toBe('completed');
    f.session.transactWrite('fixture.edge',()=>db.prepare(`INSERT INTO feature_dependencies(id,created_at,project_id,revision,updated_at,phase_id,feature_id,depends_on_id)
      VALUES(?,?,?,1,?,'phase-1',?,?)`).run(randomUUID(),NOW,f.projectId,NOW,successor,f.featureId));
    if (order === 'completed-predecessor') {
      db.prepare("UPDATE tasks SET status='passed' WHERE feature_id=?").run(f.featureId);
      db.prepare("UPDATE features SET status='completed',delivery_status='succeeded' WHERE id=?").run(f.featureId);
      const settings = db.prepare('SELECT revision,payload FROM project_settings WHERE project_id=?').get(f.projectId) as { revision: number; payload: string } | undefined;
      const payload = settings ? JSON.parse(settings.payload) : { schemaVersion: 2 };
      payload.policies = { ...payload.policies, verification: { requireChecksBeforeDone: true } };
      expect((await f.submit(settings ? 'settings.project.update' : 'settings.project.create', payload,
        { scope: f.scope, ...(settings ? { expectedRevision: settings.revision } : {}) })).status).toBe('completed');
      const revised = db.prepare('SELECT revision FROM features WHERE id=?').get(successor) as { revision: number };
      expect((await f.submit('feature.plan.decide', { featureId: successor, planDigest: feature.plan_digest, decision: 'approve', reason: 'new successor policy' },
        { scope: f.scope, expectedRevision: revised.revision })).status).toBe('completed');
    }
    const preview=createExecutionPreviewService({views:createSqlitePlanAccess(f.session),inspector:createRepositoryInspector(),
      workspace:createBaselineWorkspaceReader(),permissions:TRUSTED_PROJECT_PERMISSIONS_READER,nowMs:()=>NOW});
    const service=createExecutionStartService({preview,permissions:TRUSTED_PROJECT_PERMISSIONS_READER,nowMs:()=>NOW});
    const featureIds = [f.featureId,successor].sort();
    if (order === 'descending') featureIds.reverse();
    const preparedPreview=await preview.previewExecution(f.projectId,{featureIds,budget:{...f.budget}});
    expect(preparedPreview.status).toBe('authorization_ready');
    const payload = {featureIds,budget:{...f.budget} as Record<string,unknown>,previewDigest:preparedPreview.previewDigest!,retryBatchId:null as null,labels:[]};
    const prepared=await service.prepareExecutionStart(f.projectId,payload);
    if (prepared.kind !== 'fresh') throw new Error('expected fresh authorization');
    const commandId=randomUUID(),issuedAt=new Date(NOW).toISOString();
    const receipt=f.atomic.transact('fixture.authorize',tx=>service.submitExecutionStart({principalId:f.owner.principalId,commandId,
      scope:f.scope as {kind:'project';projectId:string},requestDigest:'a'.repeat(64),issuedAt},{payload,scope:f.scope as {kind:'project';projectId:string}},tx,prepared,{schedulerAssembled:true}));
    expect(receipt.status).toBe('accepted');
    if(receipt.status!=='accepted'||receipt.schemaVersion!==6)throw new Error('expected work accepted');
    expect(f.atomic.transact('fixture.replay', tx => tx.findReceipt(f.owner.principalId, commandId)))
      .toMatchObject({ status: 'accepted', runId: receipt.runId });
    const runs=db.prepare('SELECT id,feature_id,input_snapshot FROM runs WHERE batch_id=?').all(receipt.batchId) as {id:string;feature_id:string;input_snapshot:string}[];
    expect(runs).toHaveLength(order === 'completed-predecessor' ? 1 : 2);
    expect(receipt.runIds ?? [receipt.runId]).toEqual(prepared.scopeFeatureIds.filter(id => runs.some(run => run.feature_id === id)).map(id => runs.find(run => run.feature_id === id)!.id));
    const target=runs.find(run=>run.feature_id===successor)!;
    const input=JSON.parse(target.input_snapshot);
    expect(input.workspaceBaseline).toBeUndefined();
    expect(input.integrationAuthorization).toMatchObject({scopeFeatureIds:expect.arrayContaining([f.featureId,successor]),
      dependencies:[{featureId:successor,dependsOnId:f.featureId,revision:1}]});
    expect(f.atomic.transact('read',tx=>readRunExecutionBaseline(db,tx.getExecutionRun(f.projectId,target.id)))).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({n:0});
    expect(db.prepare('SELECT COUNT(*) AS n FROM managed_workspaces').get()).toEqual({n:0});
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_execution_baselines').get()).toEqual({n:0});
    if (order === 'completed-predecessor') {
      db.prepare("UPDATE tasks SET status='passed' WHERE feature_id=?").run(successor);
      const settled = f.atomic.transact('fixture.finish', tx => {
        const current = tx.getFeaturePlan(f.projectId, successor).feature;
        const run = tx.getExecutionRun(f.projectId, target.id);
        const batch = tx.getExecutionBatch(f.projectId, receipt.batchId);
        return tx.finalizeFeatureDelivery({ projectId: f.projectId, featureId: successor, runId: target.id, batchId: batch.id,
          expectedFeatureRevision: current.revision, expectedRunRevision: run.revision, expectedBatchRevision: batch.revision,
          outcome: 'completed', deliveryStatus: 'succeeded', reason: 'verified_delivery', operationId: null });
      });
      expect(settled.batch.status).toBe('succeeded');
      expect(db.prepare('SELECT count(*) AS n FROM runs WHERE feature_id=?').get(f.featureId)).toEqual({ n: 0 });
    }
    expect(()=>db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run('{}',target.id)).toThrow(/immutable/);
  }finally{f.close();}
});
