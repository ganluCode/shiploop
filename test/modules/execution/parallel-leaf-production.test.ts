import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { seedApprovalWaitingVerification } from '../../helpers/p03-7/approval-continue-seed.ts';
import { git } from '../../helpers/git-repo.ts';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSqliteProjectLifecycleAccess } from '../../../packages/core/src/adapters/sqlite/project-lifecycle.ts';

it.each([false,true,'single','successor'] as const)('production parallel delivery, conflict=%s, preserves main and explicit authorization', async mode => {
  const conflict=mode===true,leafCount=mode==='single'?1:2;
  const stage=(name:string)=>console.info(`parallel-leaf: ${name}`);
  const check = { checkKey:'tests',scope:'module' as const,kind:'command' as const,
    argv:[process.execPath,'-e',"console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['tests']}))"],
    cwdRef:null,environmentRef:null,timeout:5000,required:true,requirementRefs:[] };
  const f = await openDeliveryVertical({parallelLeafFiles:conflict?'conflict':true,reserveFinalResources:false,
    gitAgentRuntimeFactory: authority=>({async start(request) {
      const binding=await authority.resolve(request);
      const cwd=join(binding.workspaceRoots[binding.cwd.root]!,binding.cwd.relativePath);
      await writeFile(join(cwd,'leaf.txt'),'resolved leaf composition\n');
      const changedPaths=await authority.inspectCandidate(request);
      return {result:Promise.resolve({schemaVersion:1,repairId:request.authorization.repairId,terminal:'completed',execution:request.execution,
        changedPaths,verification:{strategyId:request.authorization.verification.strategyId,strategyDigest:request.authorization.verification.digest,outputDigest:null,exitCode:null},
        usage:{consumedTokens:10,runtimeMs:1},failure:null,stop:{confirmed:true,detail:null}}),stopped:Promise.resolve({confirmed:true,detail:null}),
        async cancel(){return {accepted:true,reason:null};}};
    }}),
    verificationPolicy:{checkDefinitions:[check],fullFallback:{checkRefs:['tests']},featureChecks:['tests'],phaseChecksByPhase:{'phase-1':['tests']}} });
  const {projectId,featureId} = f.fixture;
  const scope = {kind:'project',projectId};
  const submit = (operation:string,payload:unknown,expectedRevision?:number,commandId:string=randomUUID()) => f.core.commandService.submit(f.owner,
    {schemaVersion:5,commandId,issuedAt:new Date(BINDING_NOW).toISOString(),operation,scope,
      ...(expectedRevision===undefined?{}:{expectedRevision}),payload});
  const completed = async (operation:string,payload:unknown,expectedRevision?:number) => {
    const receipt = await submit(operation,payload,expectedRevision);
    expect(receipt.status,JSON.stringify(receipt)).toBe('completed');
    if(receipt.status!=='completed')throw new Error('command rejected');return receipt.result as any;
  };
  try {
    stage('upstream closeout');
    await f.core.workExecution.scan();
    expect(f.db.prepare('SELECT status FROM features WHERE id=?').get(featureId)).toEqual({status:'completed'});
    const cfg = await f.core.configurationService.getCurrentSettings(scope);
    await completed('settings.project.update',{...cfg.payload,policies:{...cfg.payload.policies,
      executionLimits:{maxConcurrentWorks:2}}},cfg.revision);
    const ids:string[]=[];
    for(let i=0;i<leafCount;i++) {
      const phase = f.db.prepare('SELECT revision FROM phases WHERE id=?').get('phase-1') as {revision:number};
      const plan = await completed('feature.plan.import',{phaseId:'phase-1',plan:{schemaVersion:1,
        feature:{title:`Leaf ${i}`,description:null,labels:[],sourceRefs:[]},
        tasks:[{id:`leaf-${i}`,title:'Leaf task',acceptance:{criteria:['leaf delivered']},
          requirementsRefs:[{artifactId:f.fixture.requirementArtifactId}],dependsOn:[]}] }},phase.revision);
      ids.push(plan.feature.id);
    }
    const phase=f.db.prepare('SELECT revision FROM phases WHERE id=?').get('phase-1') as {revision:number};
    await completed('feature.dag.update',{phaseId:'phase-1',edges:ids.map(id=>({featureId:id,dependsOnId:featureId}))},phase.revision);
    for(const id of ids) {
      const current=f.db.prepare('SELECT revision,plan_digest FROM features WHERE id=?').get(id) as {revision:number;plan_digest:string};
      await completed('feature.plan.decide',{featureId:id,planDigest:current.plan_digest,decision:'approve',reason:'offline test'},current.revision);
    }
    const budget={batch:{maxRuns:2,maxTotalAttempts:10,maxRuntimeStarts:10,maxNoProgressRuns:2,deadlineUtcMs:BINDING_NOW+3600000},
      run:{maxAttemptsPerRun:5,runTimeLimitMs:3600000}};
    const preview = await f.core.executionPreview.previewExecution(projectId,{featureIds:ids,budget});
    stage('leaf preview');
    expect(preview.status,JSON.stringify(preview)).toBe('authorization_ready');
    const started = await submit('execution.start',{featureIds:ids,budget,previewDigest:preview.previewDigest});
    expect(started.status,JSON.stringify(started)).toBe('accepted');
    if(started.status!=='accepted' || !('batchId' in started))throw new Error('not started');
    const main=f.head();
    const scan=await f.core.workExecution.scan();
    stage('leaf dispatch');
    expect(scan.runs.filter(run=>run.claimed),JSON.stringify(scan)).toHaveLength(leafCount);
    await expect.poll(()=>f.core.workExecution.activeAttemptIds(),{timeout:15000}).toEqual([]);
    for(let i=0;i<leafCount;i++) {
      const run=f.db.prepare('SELECT id FROM runs WHERE feature_id=? ORDER BY created_at DESC LIMIT 1').get(ids[i]) as {id:string};
      await seedApprovalWaitingVerification({fixture:{...f.fixture,featureId:ids[i],runId:run.id},completion:f.core.taskVerificationCompletion,
        taskId:`leaf-${i}`,approvalItem:false,checkDefinition:check});
      stage(`leaf ${i} verification`);
    }
    await f.core.workExecution.scan();
    stage('leaf closeouts');
    expect(f.db.prepare('SELECT status FROM features WHERE id IN (?,?)').all(ids[0],ids[1]??ids[0])).toEqual(ids.map(()=>({status:'completed'})));
    const batch=f.db.prepare('SELECT revision,status FROM execution_batches WHERE id=?').get(started.batchId) as {revision:number;status:string};
    expect(batch.status).toBe('succeeded');
    if(mode==='successor') {
      const revision=(f.db.prepare('SELECT revision FROM phases WHERE id=?').get('phase-1') as {revision:number}).revision;
      const plan=await completed('feature.plan.import',{phaseId:'phase-1',plan:{schemaVersion:1,
        feature:{title:'Future composition repair',description:null,labels:[],sourceRefs:[]},
        tasks:[{id:'future-task',title:'Future task',acceptance:{criteria:['composed']},
          requirementsRefs:[{artifactId:f.fixture.requirementArtifactId}],dependsOn:[]}]}},revision);
      const current=(f.db.prepare('SELECT revision FROM phases WHERE id=?').get('phase-1') as {revision:number}).revision;
      await completed('feature.dag.update',{phaseId:'phase-1',edges:[
        ...ids.map(id=>({featureId:id,dependsOnId:featureId})),
        ...ids.map(id=>({featureId:plan.feature.id,dependsOnId:id})),
      ]},current);
    }
    const stale=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId},batch.revision+1);
    expect(stale.status).toBe('rejected');
    expect(f.db.prepare('SELECT id FROM phase_delivery_candidates').all()).toEqual([]);
    await f.core.batchFinalizationRuntime.scan();
    const automatic=f.db.prepare('SELECT command_id FROM phase_delivery_candidates WHERE batch_id=?').get(started.batchId) as {command_id:string};
    expect(automatic).toBeDefined();
    const commandId=automatic.command_id;
    const receipt=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId},batch.revision,commandId);
    stage('batch finalization');
    if(conflict) {
      expect(receipt.status,JSON.stringify(receipt)).toBe('rejected');
      const candidate=f.db.prepare('SELECT id,revision,status,integration FROM phase_delivery_candidates WHERE batch_id=?').get(started.batchId) as
        {id:string;revision:number;status:string;integration:string};
      expect(candidate.status,JSON.stringify(candidate)).toBe('blocked');
      expect(JSON.parse(candidate.integration).reason).toBe('merge_conflict');
      const payload={phaseId:'phase-1',batchId:started.batchId,candidateId:candidate.id,expectedCandidateRevision:candidate.revision,
        writablePaths:['leaf.txt'],budget:{remainingAttempts:1,remainingTokens:1000,remainingRuntimeMs:300000,deadlineUtcMs:BINDING_NOW+600000},
        strategy:{runtime:'pi',provider:'test-provider',model:'fake-model'}};
      const before=f.counts();
      const wrong=await submit('execution.batch.repair.authorize',{...payload,writablePaths:['README.md']},batch.revision);
      expect(wrong.status,JSON.stringify(wrong)).toBe('rejected');
      expect(f.db.prepare('SELECT authorization_id FROM batch_delivery_repair_authorizations').all()).toHaveLength(0);
      const grantCommand=randomUUID();
      const staleGrant=await submit('execution.batch.repair.authorize',{...payload,expectedCandidateRevision:candidate.revision+1},batch.revision);
      expect(staleGrant.status).toBe('rejected');
      const expiredGrant=await submit('execution.batch.repair.authorize',{...payload,budget:{...payload.budget,deadlineUtcMs:BINDING_NOW-1}},batch.revision);
      expect(expiredGrant.status).toBe('rejected');
      const conflicted=f.db.prepare("SELECT id FROM git_operations WHERE json_extract(budget_snapshot,'$.batchCandidateId')=?").get(candidate.id) as {id:string};
      const unknownLaunch=randomUUID();
      f.db.prepare('INSERT INTO batch_delivery_processes(project_id,operation_id,launch_id,process_identity,created_at) VALUES(?,?,?,?,?)')
        .run(projectId,conflicted.id,unknownLaunch,JSON.stringify({launchId:unknownLaunch,pid:999999,processGroupId:999999,startTime:'unknown'}),BINDING_NOW);
      const uncertain=await submit('execution.batch.repair.authorize',payload,batch.revision);
      expect(uncertain.status,JSON.stringify(uncertain)).toBe('rejected');
      expect((uncertain as any).error.details.reason).toBe('integration_stop_unconfirmed');
      expect(createSqliteProjectLifecycleAccess(f.fixture.session).readProjectArchiveCloseout(projectId))
        .toMatchObject({clear:false,blockers:{unconfirmedStops:1}});
      const phaseRevision=(f.db.prepare('SELECT revision FROM phases WHERE id=?').get('phase-1') as {revision:number}).revision;
      const close=await submit('phase.close',{phaseId:'phase-1'},phaseRevision);
      expect(close.status,JSON.stringify(close)).toBe('rejected');
      expect((close as any).error.details.reason).toBe('phase_execution_active');
      // Fixture-only census transition; no real process or production evidence is changed.
      f.db.prepare('UPDATE batch_delivery_processes SET stopped=1 WHERE launch_id=?').run(unknownLaunch);
      const grant=await submit('execution.batch.repair.authorize',payload,batch.revision,grantCommand);
      expect(grant.status,JSON.stringify(grant)).toBe('completed');
      expect((grant as any).result).toMatchObject({status:'authorized',runtimeExecuted:false,candidateId:candidate.id});
      const replay=await submit('execution.batch.repair.authorize',payload,batch.revision,grantCommand);
      expect(replay.replayed).toBe(true);
      expect(f.db.prepare('SELECT authorization_id FROM batch_delivery_repair_authorizations').all()).toHaveLength(1);
      expect(f.counts()).toEqual(before);
      const projected=await f.core.queryService.getBatchDelivery(f.owner,{projectId,batchId:started.batchId});
      expect(projected.finalization).toMatchObject({candidateId:candidate.id,status:'blocked',
        reason:'merge_conflict',repairAuthorizationId:(grant as any).result.authorizationId});
      expect(f.head()).toBe(main);
      expect(f.db.prepare('SELECT status FROM phase_delivery_candidates WHERE id=?').get(candidate.id)).toEqual({status:'blocked'});
      const repairCommand=randomUUID();
      const repaired=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId,
        repairAuthorizationId:(grant as any).result.authorizationId},batch.revision,repairCommand);
      expect(repaired.status,JSON.stringify(repaired)).toBe('completed');
      const replayRepair=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId,
        repairAuthorizationId:(grant as any).result.authorizationId},batch.revision,repairCommand);
      expect(replayRepair.replayed).toBe(true);
      expect(f.db.prepare('SELECT status FROM phase_delivery_candidates WHERE id=?').get(candidate.id)).toEqual({status:'blocked'});
      expect(f.db.prepare("SELECT event_key FROM batch_repair_events WHERE event_key='claim'").all()).toHaveLength(1);
      const newCommand=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId,
        repairAuthorizationId:(grant as any).result.authorizationId},batch.revision);
      expect(newCommand.status).toBe('rejected');
      const repairedResult=(repaired as any).result;
      const repairedView=await f.core.queryService.getBatchDelivery(f.owner,{projectId,batchId:started.batchId});
      expect(repairedView.finalization).toMatchObject({candidateId:repairedResult.candidateId,status:'ready_for_phase_approval',
        repairAuthorizationId:(grant as any).result.authorizationId});
      const approval=await submit('phase.delivery.approve',{phaseId:'phase-1',batchId:started.batchId,
        candidateId:repairedResult.candidateId,expectedCandidateRevision:repairedResult.candidateRevision},batch.revision);
      expect(approval.status,JSON.stringify(approval)).toBe('completed');
      expect(f.head()).toBe(main);
      return;
    }
    expect(receipt.status,JSON.stringify({receipt,candidates:f.db.prepare('SELECT status,integration,verification FROM phase_delivery_candidates').all(),
      integrations:f.db.prepare("SELECT status,reason_code FROM git_operations WHERE operation_type='integration'").all()})).toBe('completed');
    if(receipt.status!=='completed')throw new Error('finalization rejected');
    expect((receipt.result as any).status).toBe('ready_for_phase_approval');
    const coverage=f.db.prepare('SELECT approved_inputs,leaves FROM phase_delivery_candidates WHERE batch_id=?').get(started.batchId) as {approved_inputs:string;leaves:string};
    expect(JSON.parse(coverage.approved_inputs).map((entry:any)=>entry.inputId).sort()).toEqual([featureId,...ids].sort());
    for(const leaf of JSON.parse(coverage.leaves))expect(leaf.coveredInputs.map((entry:any)=>entry.inputId)).toContain(featureId);
    expect(f.head()).toBe(main);
    expect(f.db.prepare('SELECT status,delivery_status FROM phases WHERE id=?').get('phase-1')).toEqual({status:'open',delivery_status:'not_requested'});
    const replay=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId},batch.revision,commandId);
    expect(replay.status).toBe('completed');
    expect(replay.replayed).toBe(true);
    const source=f.db.prepare("SELECT worktree_path FROM git_operations WHERE operation_type='integration' AND json_extract(budget_snapshot,'$.batchCandidateId')=?")
      .get((receipt.result as any).candidateId) as {worktree_path:string};
    for(const id of ids)expect(git(['cat-file','-e',`HEAD:${id}.txt`],source.worktree_path)).toBe('');
    const candidate=(receipt.result as any);
    const badApproval=await submit('phase.delivery.approve',{phaseId:'phase-1',batchId:started.batchId,
      candidateId:candidate.candidateId,expectedCandidateRevision:candidate.candidateRevision+1},batch.revision);
    expect(badApproval.status,JSON.stringify(badApproval)).toBe('rejected');
    const approval=await submit('phase.delivery.approve',{phaseId:'phase-1',batchId:started.batchId,
      candidateId:candidate.candidateId,expectedCandidateRevision:candidate.candidateRevision},batch.revision);
    if(mode==='successor') {
      expect(approval.status,JSON.stringify(approval)).toBe('rejected');
      expect((approval as any).error.details.reason).toBe('phase_leaf_outside_batch');
      expect(f.db.prepare("SELECT status FROM tasks WHERE id='future-task'").get()).toEqual({status:'pending'});
      expect(f.head()).toBe(main);
      return;
    }
    expect(approval.status,JSON.stringify(approval)).toBe('completed');
    expect((approval as any).result.status).toBe('approved');
    expect(f.head()).toBe(main);
  } finally { await f.close(); }
},240000);
