import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { seedApprovalWaitingVerification } from '../../helpers/p03-7/approval-continue-seed.ts';
import { git } from '../../helpers/git-repo.ts';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSqliteProjectLifecycleAccess } from '../../../packages/core/src/adapters/sqlite/project-lifecycle.ts';

it.each([false,true,'repair-check-failed','single','successor','lost-verification-projection','lost-merge-journal','partial-merge-journal','reverify-original','reverify-repair'] as const)('production parallel delivery, mode=%s, preserves main and explicit authorization', async mode => {
  const conflict=mode===true || mode==='repair-check-failed',leafCount=mode==='single'?1:2;
  const stage=(name:string)=>console.info(`parallel-leaf: ${name}`);
  const reverify = mode === 'reverify-original' || mode === 'reverify-repair';
  const reverifyMarker = join('/tmp', `batch-reverify-${randomUUID()}.marker`);
  const check = { checkKey:'tests',scope:'module' as const,kind:'command' as const,
    argv:[process.execPath,'-e', (mode === 'repair-check-failed'
      ? "const fs=require('node:fs');if(fs.existsSync('leaf.txt')&&fs.readFileSync('leaf.txt','utf8').startsWith('resolved leaf composition'))process.exitCode=7;"
      : reverify ? `if(process.cwd().includes('/integrations/')&&!require('node:fs').existsSync(${JSON.stringify(reverifyMarker)}))process.exitCode=7;` : '') + "console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['tests']}))"],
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
  let testError: unknown;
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
    if (mode === 'lost-verification-projection') {
      f.db.exec(`CREATE TRIGGER lost_batch_projection BEFORE UPDATE ON phase_delivery_candidates
        WHEN NEW.status='ready_for_phase_approval' BEGIN SELECT RAISE(ABORT, 'injected projection failure'); END`);
    }
    const interruptedMerge = mode === 'lost-merge-journal' || mode === 'partial-merge-journal';
    if (interruptedMerge) {
      const predicate = mode === 'partial-merge-journal'
        ? "json_array_length(NEW.observation,'$.steps') > 0"
        : "json_extract(NEW.observation,'$.outcome')='pending_verification'";
      f.db.exec(`CREATE TRIGGER lost_merge_journal BEFORE INSERT ON git_integration_observations
        WHEN ${predicate}
        BEGIN SELECT RAISE(ABORT, 'injected batch merge observation failure'); END`);
    }
    await f.core.batchFinalizationRuntime.scan();
    if (interruptedMerge) {
      f.db.exec('DROP TRIGGER lost_merge_journal');
      const candidate = f.db.prepare('SELECT id,status FROM phase_delivery_candidates WHERE batch_id=?')
        .get(started.batchId) as {id:string;status:string};
      expect(candidate.status).toBe('reconciliation_required');
      const operations = () => f.db.prepare(`SELECT id,status,worktree_path,actual_commit FROM git_operations
        WHERE operation_type='integration' AND json_extract(budget_snapshot,'$.batchCandidateId')=?`).all(candidate.id) as
        {id:string;status:string;worktree_path:string;actual_commit:string|null}[];
      const [original] = operations();
      expect(original?.status).toBe('pending');
      const head = git(['rev-parse', 'HEAD'], original!.worktree_path).trim();
      const payload = {phaseId:'phase-1',batchId:started.batchId};
      const launchId = randomUUID();
      f.db.prepare(`INSERT INTO batch_delivery_processes(project_id,operation_id,launch_id,process_identity,created_at)
        VALUES(?,?,?,?,?)`).run(projectId,original!.id,launchId,'{}',BINDING_NOW);
      try {
        const blocked = await submit('execution.batch.finalize',payload,batch.revision);
        expect(blocked,JSON.stringify(blocked)).toMatchObject({status:'rejected'});
        expect(JSON.stringify(blocked)).toContain('previous_writer_stop_unconfirmed');
        expect(git(['rev-parse', 'HEAD'], original!.worktree_path).trim()).toBe(head);
      } finally {
        f.db.prepare('UPDATE batch_delivery_processes SET stopped=1 WHERE launch_id=?').run(launchId);
      }
      const dirtyFile = join(original!.worktree_path,'recovery-drift.txt');
      await writeFile(dirtyFile,'unattributed bytes\n');
      const dirty = await submit('execution.batch.finalize',payload,batch.revision);
      expect(dirty,JSON.stringify(dirty)).toMatchObject({status:'rejected'});
      expect(JSON.stringify(dirty)).toContain('workspace_dirty');
      await unlink(dirtyFile);
      const commandId = randomUUID();
      const recovered = await submit('execution.batch.finalize',payload,batch.revision,commandId);
      expect(recovered,JSON.stringify(recovered)).toMatchObject({status:'completed',result:{candidateId:candidate.id}});
      expect(await submit('execution.batch.finalize',payload,batch.revision,commandId))
        .toMatchObject({status:'completed',replayed:true,result:{candidateId:candidate.id}});
      const integratedHead = git(['rev-parse','HEAD'],original!.worktree_path).trim();
      if (mode === 'partial-merge-journal') expect(git(['rev-parse','HEAD^1'],original!.worktree_path).trim()).toBe(head);
      else expect(integratedHead).toBe(head);
      expect(operations()).toEqual([{...original,status:'succeeded',actual_commit:integratedHead}]);
      expect(f.db.prepare('SELECT id,status FROM phase_delivery_candidates WHERE batch_id=?').all(started.batchId))
        .toEqual([{id:candidate.id,status:'ready_for_phase_approval'}]);
      return;
    }
    if (mode === 'lost-verification-projection') {
      f.db.exec('DROP TRIGGER lost_batch_projection');
      const candidate = f.db.prepare('SELECT id,status FROM phase_delivery_candidates WHERE batch_id=?').get(started.batchId) as { id: string; status: string };
      const operations = () => f.db.prepare("SELECT id,actual_commit FROM git_operations WHERE operation_type='integration' AND status='succeeded' AND json_extract(budget_snapshot,'$.batchCandidateId')=?").all(candidate.id);
      const before = operations();
      expect(before).toHaveLength(1);
      expect(candidate.status).toBe('awaiting_verification');
      const recoveryCommandId = randomUUID();
      const payload = { phaseId: 'phase-1', batchId: started.batchId };
      const recovered = await submit('execution.batch.finalize', payload, batch.revision, recoveryCommandId);
      expect(recovered, JSON.stringify(recovered)).toMatchObject({ status: 'completed', result: { candidateId: candidate.id } });
      const replay = await submit('execution.batch.finalize', payload, batch.revision, recoveryCommandId);
      expect(replay).toMatchObject({ status: 'completed', replayed: true, result: { candidateId: candidate.id } });
      expect(f.db.prepare('SELECT id,status FROM phase_delivery_candidates WHERE batch_id=?').get(started.batchId))
        .toEqual({ id: candidate.id, status: 'ready_for_phase_approval' });
      expect(operations()).toEqual(before);
      return;
    }
    const automatic=f.db.prepare('SELECT command_id FROM phase_delivery_candidates WHERE batch_id=?').get(started.batchId) as {command_id:string};
    expect(automatic).toBeDefined();
    const commandId=automatic.command_id;
    const receipt=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId},batch.revision,commandId);
    if (reverify) {
      expect(receipt.status).toBe('rejected');
      const source = f.db.prepare('SELECT * FROM phase_delivery_candidates WHERE command_id=?').get(commandId) as any;
      expect(source.status).toBe('blocked');
      expect(JSON.parse(source.integration).status).toBe('succeeded');
      const operation = f.db.prepare("SELECT * FROM git_operations WHERE json_extract(budget_snapshot,'$.batchCandidateId')=?").get(source.id) as any;
      const attempts = f.db.prepare('SELECT COUNT(*) AS n FROM attempts').get();
      const payload = { phaseId:'phase-1', batchId:started.batchId,
        reverification: { candidateId:source.id, expectedCandidateRevision:source.revision,
          candidateCommitSha:git(['rev-parse','HEAD'],operation.worktree_path).trim() } };
      const stale = await submit('execution.batch.finalize',{ ...payload, reverification:{...payload.reverification,expectedCandidateRevision:source.revision+1}},batch.revision);
      expect(stale).toMatchObject({status:'rejected',error:{details:{reason:'stale_revision'}}});
      await writeFile(reverifyMarker,'checks now available');
      if (mode === 'reverify-repair') {
        await writeFile(join(operation.worktree_path,'composition-fix.txt'),'controlled repair\n');
        const dirty = await submit('execution.batch.finalize',payload,batch.revision);
        expect(dirty).toMatchObject({status:'rejected',error:{details:{reason:'integration_workspace_dirty'}}});
        git(['add','composition-fix.txt'],operation.worktree_path);
        git(['-c','user.name=Fixture','-c','user.email=fixture@example.com','commit','-m','Fix composition'],operation.worktree_path);
        payload.reverification.candidateCommitSha=git(['rev-parse','HEAD'],operation.worktree_path).trim();
      }
      const retryCommand=randomUUID();
      const recovered=await submit('execution.batch.finalize',payload,batch.revision,retryCommand);
      expect(recovered,JSON.stringify(recovered)).toMatchObject({status:'completed',result:{status:'ready_for_phase_approval',
        integrationCommitSha:payload.reverification.candidateCommitSha}});
      expect(await submit('execution.batch.finalize',payload,batch.revision,retryCommand)).toMatchObject({status:'completed',replayed:true});
      expect(f.db.prepare('SELECT * FROM phase_delivery_candidates WHERE id=?').get(source.id)).toEqual(source);
      expect(f.db.prepare('SELECT * FROM git_operations WHERE id=?').get(operation.id)).toEqual(operation);
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual(attempts);
      expect(f.head()).toBe(main);
      if(recovered.status!=='completed')throw new Error('reverify failed');
      const result=recovered.result as any;
      const approved=await submit('phase.delivery.approve',{phaseId:'phase-1',batchId:started.batchId,
        candidateId:result.candidateId,expectedCandidateRevision:result.candidateRevision},batch.revision);
      expect(approved,JSON.stringify(approved)).toMatchObject({status:'completed',result:{status:'approved'}});
      await unlink(reverifyMarker);
      return;
    }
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
      const successfulIntegrations = () => f.db.prepare("SELECT id FROM git_operations WHERE operation_type='integration' AND status='succeeded' ORDER BY id").all();
      const beforeRepairIntegrations = successfulIntegrations();
      const repaired=await submit('execution.batch.finalize',{phaseId:'phase-1',batchId:started.batchId,
        repairAuthorizationId:(grant as any).result.authorizationId},batch.revision,repairCommand);
      if (mode === 'repair-check-failed') {
        expect(repaired).toMatchObject({status:'rejected',error:{details:{reason:'verification_failed'}}});
        expect(successfulIntegrations()).toEqual(beforeRepairIntegrations);
        expect(f.db.prepare('SELECT id FROM phase_delivery_approvals').all()).toEqual([]);
        expect(f.db.prepare("SELECT status FROM phase_delivery_candidates WHERE batch_id=? ORDER BY status").all(started.batchId))
          .toEqual([{status:'blocked'},{status:'blocked'}]);
        expect(f.head()).toBe(main);
        return;
      }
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
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    try { await f.close(); }
    catch (closeError) {
      if (testError) throw new AggregateError([testError, closeError], 'Delivery assertion and fixture shutdown failed');
      throw closeError;
    }
  }
},240000);
