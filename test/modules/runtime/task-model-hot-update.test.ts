import { expect, it } from 'vitest';
import { openBindingFixture, BINDING_NOW, BINDING_BUDGET, FAKE_STRATEGY } from '../../helpers/p03-6/input-binding-fixture.ts';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { resolveTaskRuntimeStrategy } from '../../../packages/core/src/application/task-runtime-strategy.ts';
import { enrichTaskNotification } from '../../../packages/core/src/adapters/sqlite/notification-task-summary.ts';
import type { WorkRuntimeContext } from '../../../packages/core/src/adapters/work-execution.ts';
import type { RuntimeExecutionRequest } from '../../../packages/core/src/ports/runtime-execution.ts';
import { createSqliteQueryStore } from '../../../packages/core/src/adapters/sqlite/query-store.ts';
import { previewTaskStrategyReapplication } from '../../../packages/core/src/application/task-strategy-preview.ts';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';
import { randomUUID } from 'node:crypto';
import { readTaskEvidenceRunIds } from '../../../packages/core/src/adapters/sqlite/task-evidence-runs.ts';
import { createSqliteDeliveredPredecessorReader } from '../../../packages/core/src/adapters/sqlite/delivered-predecessor.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';

it.each(['sameBatch','replacementBatch'])('preserves completed Tasks and uses updated defaults through closeout: %s', async mode => {
  const providers = [{ providerId: 'test-provider', models: ['fake-model', 'next-model'] }];
  const catalog = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers }]);
  const f = await openBindingFixture({ secondTask: true, secondTaskDependsOnFirst: true, confirmProjectProfile: true,
    capabilityCatalog: catalog,
    verificationPolicy: { checkDefinitions: [{ checkKey:'local',scope:'task',kind:'command',
      argv:[process.execPath,'-e',"console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['local']}))"],
      cwdRef:null,environmentRef:null,timeout:5000,required:true,requirementRefs:[] }],fullFallback:{checkRefs:['local']},featureChecks:['local'] },
    deliveryPolicy:{commitMode:'task_and_feature',gitIdentity:{name:'Test',email:'test@example.test',confirmed:true}},
  });
  const launches: {taskId:string;model:string}[]=[];
  const fake=createFakeWorkRuntimeFactory({providers,commandProcess:createCommandProcessAdapter({stopGraceMs:500,stopConfirmMs:1000}),
    toolCommands:{probe:{argv:['/usr/bin/true'],timeoutMs:5000}},
    script:{schemaVersion:1,steps:[{op:'write_file',path:'README.md',content:'work\n'},{op:'tool_command',name:'probe'},{op:'message',role:'assistant',text:'done'}]}});
  const initialBatch=f.session.database.prepare('SELECT id,config_snapshot FROM execution_batches').get();
  const core=await openCoreApplication({dataRoot:f.box.dataRoot,nowUtcMs:()=>BINDING_NOW,capabilityCatalog:catalog,
    workRuntimeFactory(context: WorkRuntimeContext){return {...fake(context),async prepareRequest(request: RuntimeExecutionRequest){
      if (!('taskId' in request.identity)) throw new Error('Expected Task execution');
      launches.push({taskId:request.identity.taskId,model:request.strategy.model});
      if(launches.length===1){
        const row=f.session.database.prepare('SELECT revision,payload FROM global_settings').get() as {revision:number;payload:string};
        const payload=JSON.parse(row.payload);payload.strategies.defaultStrategy={...FAKE_STRATEGY,model:'next-model'};
        const changed=await f.submit('settings.global.update',payload,{scope:{kind:'global'},expectedRevision:row.revision});
        expect(changed.status).toBe('completed');
      }
      return request;
    }};},
  });
  try{
    let currentRunId=f.runId;
    expect((await core.workExecution.scan()).runs[0]?.claimed).toBe(true);
    await expect.poll(()=>f.session.database.prepare("SELECT status FROM tasks WHERE id='t-1'").get(),{timeout:30000}).toEqual({status:'passed'}).catch(error=>{throw new Error(JSON.stringify({launches,runs:f.session.database.prepare('SELECT status,reason FROM runs').all(),attempts:f.session.database.prepare('SELECT status,error_kind FROM attempts').all(),checks:f.session.database.prepare('SELECT status,output_tail FROM check_results').all()}),{cause:error});});
    if(mode==='replacementBatch'){
      const submit=(operation:string,payload:Record<string,unknown>,expectedRevision?:number)=>core.commandService.submit(createLocalOwnerPrincipal(),{
        schemaVersion:5,commandId:randomUUID(),issuedAt:new Date(BINDING_NOW).toISOString(),scope:{kind:'project',projectId:f.projectId},operation,payload,
        ...(expectedRevision===undefined?{}:{expectedRevision})});
      const batch=f.session.database.prepare('SELECT id,revision FROM execution_batches').get() as {id:string;revision:number};
      expect(await submit('execution.cancel',{batchId:batch.id,runId:null},batch.revision)).toMatchObject({status:'completed'});
      const preview=await core.executionPreview.previewExecution(f.projectId,{featureIds:[f.featureId],budget:BINDING_BUDGET});
      expect(preview.status,JSON.stringify(preview)).toBe('ready');
      const started=await submit('execution.start',{featureIds:[f.featureId],budget:BINDING_BUDGET,previewDigest:preview.previewDigest});
      expect(started.status,JSON.stringify(started)).toBe('accepted');
      currentRunId=(started as {runId:string}).runId;
    }
    await core.workExecution.scan();
    await expect.poll(()=>f.session.database.prepare("SELECT status FROM tasks WHERE id='t-2'").get(),{timeout:30000}).toEqual({status:'passed'});
    expect(launches).toEqual([{taskId:'t-1',model:'fake-model'},{taskId:'t-2',model:'next-model'}]);
    expect(f.session.database.prepare('SELECT id,config_snapshot FROM execution_batches WHERE id=?').get((initialBatch as {id:string}).id)).toEqual(initialBatch);
    const rows=f.session.database.prepare('SELECT id,task_id,input_snapshot,run_id FROM attempts ORDER BY task_id').all() as {id:string;task_id:string;input_snapshot:string;run_id:string}[];
    expect(rows.map(r=>JSON.parse(r.input_snapshot).selectedStrategy.model)).toEqual(['fake-model','next-model']);
    for(const row of rows){
      const notification=enrichTaskNotification(f.session.database,f.projectId,{kind:'task_started',taskId:row.task_id,attemptId:row.id,runId:row.run_id},BINDING_NOW);
      expect(notification.models).toEqual([`test-provider/${row.task_id==='t-1'?'fake-model':'next-model'}`]);
    }
    if (mode === 'replacementBatch') {
      const evidence = () => readTaskEvidenceRunIds(f.session, { projectId: f.projectId, featureId: f.featureId, runId: currentRunId });
      expect(evidence()).toEqual(new Set([f.runId, currentRunId]));
    }
    await core.workExecution.scan();
    expect(f.session.database.prepare('SELECT status,reason FROM runs WHERE id=?').get(currentRunId)).toMatchObject({status:'succeeded'});
    const reader = createSqliteDeliveredPredecessorReader(f.session);
    const delivered = createSqliteAtomicCommandStore(f.session).transact('test.readDelivery', tx =>
      reader.readInTransaction(tx, f.projectId, f.featureId, tx.getRepositoryBinding(f.projectId)));
    expect(delivered.run.id).toBe(currentRunId);
    const counts=f.session.database.prepare('SELECT count(*) n FROM attempts').get();
    await core.workExecution.scan();
    expect(f.session.database.prepare('SELECT count(*) n FROM attempts').get()).toEqual(counts);
  }finally{await core.workExecution.close();core.close();f.close();}
},90000);

it('keeps explicit overrides and replaces the complete default route without increasing limits',()=>{
  const task={executionConfig:{schemaVersion:2,...FAKE_STRATEGY,credentialRef:'credential://old',fallbacks:[{...FAKE_STRATEGY,model:'old-fallback'}],workTimeoutMs:120000},configSource:'project_default',configSourceKey:'modelMap.medium',complexity:'medium' as const};
  const settings={global:null,project:{scopeRevision:2,payload:{schemaVersion:2 as const,strategies:{modelMap:{medium:{runtime:'fake',provider:'new-provider',model:'new-model'}}},policies:{executionLimits:{workTimeoutMs:240000}}}}};
  expect(resolveTaskRuntimeStrategy(task,settings).executionConfig).toEqual({schemaVersion:2,runtime:'fake',provider:'new-provider',model:'new-model',workTimeoutMs:120000});
  expect(resolveTaskRuntimeStrategy({...task,configSource:'task_edit'},settings).executionConfig).toEqual(task.executionConfig);
});

it('can restore defaults for an unstarted Task after retiring its Batch, but never for an active scope',async()=>{
  const f=await openBindingFixture();
  const catalog=createStaticRuntimeCapabilityCatalog([{runtimeId:'fake',providers:[{providerId:'test-provider',models:['fake-model']}]}]);
  const core=await openCoreApplication({dataRoot:f.box.dataRoot,nowUtcMs:()=>BINDING_NOW,capabilityCatalog:catalog});
  const preview=()=>previewTaskStrategyReapplication({projectId:f.projectId,taskIds:['t-1']},{reads:createSqliteQueryStore(f.session),capabilityCatalog:catalog});
  try{
    expect(preview().blockedReasons).toContain('active_execution_inputs');
    const batch=f.session.database.prepare('SELECT id,revision FROM execution_batches').get() as {id:string;revision:number};
    expect(await core.commandService.submit(createLocalOwnerPrincipal(),{schemaVersion:5,commandId:randomUUID(),issuedAt:new Date(BINDING_NOW).toISOString(),
      operation:'execution.cancel',scope:{kind:'project',projectId:f.projectId},expectedRevision:batch.revision,payload:{batchId:batch.id,runId:null}})).toMatchObject({status:'completed'});
    expect(preview().status).toBe('ready');
  }finally{await core.workExecution.close();core.close();f.close();}
});
