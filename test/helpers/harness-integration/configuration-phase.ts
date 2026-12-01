import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBindingFixture, BINDING_NOW, FAKE_STRATEGY } from '../p03-6/input-binding-fixture.ts';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory, createFakeRuntimeGate } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { enrichTaskNotification } from '../../../packages/core/src/adapters/sqlite/notification-task-summary.ts';
import { createSqliteDeliveredPredecessorReader } from '../../../packages/core/src/adapters/sqlite/delivered-predecessor.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import type { WorkRuntimeContext } from '../../../packages/core/src/adapters/work-execution.ts';
import type { RuntimeExecutionRequest } from '../../../packages/core/src/ports/runtime-execution.ts';
import { validateEvidence, type Identity } from './scenarios.ts';
import { git } from '../git-repo.ts';
/** No resource is allocated until this explicit Phase function is invoked. */
export async function runConfigurationFreezeScenario(directory?: string) {
  const gate = createFakeRuntimeGate();
  let barrierReached=false;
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
    gates:{configuration:{get released(){return gate.released;},wait(){barrierReached=true;return gate.wait();}}},
    toolCommands:{probe:{argv:['/usr/bin/true'],timeoutMs:5000}},
    script:{schemaVersion:1,steps:[{op:'message',role:'assistant',text:'configuration barrier ready'},{op:'await_gate',name:'configuration'},{op:'write_file',path:'README.md',content:'work\n'},{op:'tool_command',name:'probe'},{op:'message',role:'assistant',text:'done'}]}});
  const initialBatch=f.session.database.prepare('SELECT id,config_snapshot FROM execution_batches').get();
  const core=await openCoreApplication({dataRoot:f.box.dataRoot,nowUtcMs:()=>BINDING_NOW,capabilityCatalog:catalog,
    workRuntimeFactory(context: WorkRuntimeContext){return {...fake(context),async prepareRequest(request: RuntimeExecutionRequest){
      if (!('taskId' in request.identity)) throw new Error('Expected Task execution');
      launches.push({taskId:request.identity.taskId,model:request.strategy.model});
      return request;
    }};},
  });
  try{
    const currentRunId=f.runId;
    expect((await core.workExecution.scan()).runs[0]?.claimed).toBe(true);
    await expect.poll(()=>barrierReached,{timeout:15000}).toBe(true);
    expect(f.session.database.prepare("SELECT status FROM sessions WHERE attempt_id=(SELECT id FROM attempts WHERE task_id='t-1')").get()).toMatchObject({status:'started'});
    expect(f.session.database.prepare("SELECT count(*) n FROM attempts WHERE task_id='t-2'").get()).toEqual({n:0});
    const first = f.session.database.prepare("SELECT input_snapshot,input_digest FROM attempts WHERE task_id='t-1'").get();
    const settings = f.session.database.prepare('SELECT revision,payload FROM global_settings').get() as {revision:number;payload:string};
    const changedPayload=JSON.parse(settings.payload);changedPayload.strategies.defaultStrategy={...FAKE_STRATEGY,model:'next-model'};
    expect(await f.submit('settings.global.update',changedPayload,{scope:{kind:'global'},expectedRevision:settings.revision})).toMatchObject({status:'completed'});
    expect(f.session.database.prepare("SELECT input_snapshot,input_digest FROM attempts WHERE task_id='t-1'").get()).toEqual(first);
    gate.release();
    await expect.poll(()=>f.session.database.prepare("SELECT status FROM tasks WHERE id='t-1'").get(),{timeout:30000}).toEqual({status:'passed'}).catch(error=>{throw new Error(JSON.stringify({launches,runs:f.session.database.prepare('SELECT status,reason FROM runs').all(),attempts:f.session.database.prepare('SELECT status,error_kind FROM attempts').all(),checks:f.session.database.prepare('SELECT status,output_tail FROM check_results').all()}),{cause:error});});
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
    await core.workExecution.scan();
    expect(f.session.database.prepare('SELECT status,reason FROM runs WHERE id=?').get(currentRunId)).toMatchObject({status:'succeeded'});
    const reader = createSqliteDeliveredPredecessorReader(f.session);
    const delivered = createSqliteAtomicCommandStore(f.session).transact('test.readDelivery', tx =>
      reader.readInTransaction(tx, f.projectId, f.featureId, tx.getRepositoryBinding(f.projectId)));
    expect(delivered.run.id).toBe(currentRunId);
    const counts=f.session.database.prepare('SELECT count(*) n FROM attempts').get();
    await core.workExecution.scan();
    expect(f.session.database.prepare('SELECT count(*) n FROM attempts').get()).toEqual(counts);
    if(directory){
      mkdirSync(directory,{recursive:true});
      const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
      const config=f.session.database.prepare('SELECT payload FROM global_settings').get() as {payload:string};
      const facts={request:launches,'input-digest':rows.map(row=>({attemptId:row.id,input:sha(row.input_snapshot)})),
        sqlite:{attempts:rows,sessions:f.session.database.prepare('SELECT id,attempt_id,status FROM sessions').all()},
        budget:{before:initialBatch,after:f.session.database.prepare('SELECT id,config_snapshot,runtime_starts FROM execution_batches').all()},
        'single-start':{launches,counts},git:{head:git(['rev-parse','HEAD'],String((f.session.database.prepare('SELECT canonical_path FROM managed_workspaces WHERE feature_id=?').get(f.featureId) as {canonical_path:string}).canonical_path)).trim()}};
      const refs=Object.entries(facts).map(([kind,value])=>{const body=JSON.stringify(value,null,2)+'\n';const ref=kind+'.json';writeFileSync(join(directory,ref),body);return {kind,ref,sha256:sha(body)};});
      const identity:Identity={sha:git(['rev-parse','HEAD'],process.cwd()).trim(),node:process.version,
        adapter:'offline-f12-1',scenario:'FREEZE-SESSION-A-TASK-B',runId:f.runId,inputDigest:sha(JSON.stringify(rows)),configDigest:sha(config.payload)};
      const evidence={status:'passed' as const,identity,facts:refs};
      validateEvidence(evidence,identity,ref=>readFileSync(join(directory,ref)));
      writeFileSync(join(directory,'result.json'),JSON.stringify({...evidence,phaseAccepted:false,productionProviderValidation:'not_run'},null,2)+'\n');
    }

  }finally{gate.release();await core.workExecution.close();core.close();f.close();}

}
