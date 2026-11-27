import { expect, it } from 'vitest';
import { repairedIntegrationStep } from '../../../packages/core/src/application/integration-repaired-step.ts';
import { completedIntegrationRepairStep } from '../../../packages/core/src/adapters/sqlite/integration-repair-retry.ts';
import { openIntegrationFixture, sha } from '../../helpers/p05-7-integration-vertical.ts';
import { createHash } from 'node:crypto';
import { stableStringify } from '../../../packages/core/src/ports/feature-plan.ts';

function fixture() {
  const before = {reason:'merge_conflict',outcome:'blocked',steps:[],workspace:{currentHead:'base',facts:{unresolvedPaths:['shared.md']}}};
  const source = {intent:{operationId:'source',projectId:'project',runId:'run',worktreePath:'/integration',
    integrationPlan:{inputDigest:'inputs',mergeOrder:['f1','f2'],predecessors:[
      {featureId:'f1',delivery:{commitSha:'input1'}},{featureId:'f2',delivery:{commitSha:'input2'}}]}}};
  const facts = {head:'repaired',tree:'tree',parents:['base','input1']};
  const commit = {status:'succeeded',actualCommit:facts.head,actualTree:facts.tree,
    intent:{operationType:'integration_commit',projectId:'project',runId:'run',worktreePath:'/integration',budgetSnapshot:{
      gitAgentRepair:{sourceOperationId:'source',sourceInputDigest:'inputs',parents:facts.parents}}}};
  return {before,source,facts,commit};
}

it('records only the repaired step, keeping later frozen inputs pending', () => {
  const f = fixture();
  const result = repairedIntegrationStep(f.source as never,f.before as never,f.commit as never,f.facts as never);
  expect(result).toMatchObject({outcome:'merging',reason:null,workspace:{status:'ready',currentHead:'repaired',
    facts:{unresolvedPaths:[],statusPorcelain:''}},steps:[{featureId:'f1',inputSha:'input1',parentBefore:'base'}]});
  expect(result.steps).toHaveLength(1);
  expect(f.before.workspace.facts.unresolvedPaths).toEqual(['shared.md']);
});

it.each(['parent','input','head','tree','source','status','run'] as const)('rejects changed %s before recording repair progress', change => {
  const f = fixture();
  if (change==='parent') f.facts.parents=['other','input1'];
  if (change==='input') f.facts.parents=['base','input2'];
  if (change==='head') f.facts.head='other';
  if (change==='tree') f.facts.tree='other';
  if (change==='source') f.commit.intent.budgetSnapshot.gitAgentRepair.sourceOperationId='other';
  if (change==='status') f.commit.status='pending';
  if (change==='run') f.commit.intent.runId='other';
  expect(()=>repairedIntegrationStep(f.source as never,f.before as never,f.commit as never,f.facts as never))
    .toThrow(expect.objectContaining({details:{reason:'repair_merge_step_mismatch'}}));
});

it.each(['completed','unchanged','changed_evidence','wrong_parent'] as const)('checks durable earlier repair progress: %s', async scenario=>{
  const f=await openIntegrationFixture();
  try {
    const workspace={workspaceId:f.plan.integrationId,ownerId:f.intent.ownerId,ownerVersion:1,
      path:f.intent.worktreePath,gitCommonDir:f.plan.target.gitCommonDir,repoIdentity:f.intent.repoIdentity,
      targetBase:f.intent.expectedHead,plan:f.plan,gitIdentity:f.intent.gitIdentity,status:'blocked',
      currentHead:f.intent.expectedHead,steps:[],facts:{head:f.intent.expectedHead,tree:sha('d'),
        parents:[],statusPorcelain:'UU shared.md',unresolvedPaths:['shared.md']}};
    const before={outcome:'blocked',reason:'merge_conflict',steps:[],workspace};
    const step={ordinal:1,featureId:f.plan.mergeOrder[0],inputSha:f.plan.predecessors[0]!.delivery!.commitSha,
      parentBefore:f.intent.expectedHead,parents:[f.intent.expectedHead,f.plan.predecessors[0]!.delivery!.commitSha],
      commitSha:sha('e'),treeSha:sha('f'),status:'succeeded'};
    const after={outcome:'pending_verification',reason:null,steps:[step],workspace:{...workspace,status:'ready',
      currentHead:step.commitSha,steps:[step],facts:{head:step.commitSha,tree:step.treeSha,parents:step.parents,
        statusPorcelain:'',unresolvedPaths:[]}}};
    const request={projectId:f.box.projectId,source:{operationId:f.intent.operationId,evidenceId:'old-evidence',
      evidenceDigest:createHash('sha256').update(stableStringify(before)).digest('hex')}};
    if(scenario==='changed_evidence')request.source.evidenceDigest='0'.repeat(64);
    if(scenario==='wrong_parent')step.parents=[sha('a'),step.inputSha];
    const session={database:{prepare:(sql:string)=>({get:()=>sql.includes('integration_execution_claims')
      ? {intent:JSON.stringify(f.intent)} : {observation:JSON.stringify(sql.includes('AND id=?') || scenario==='unchanged'?before:after)}})}};
    expect(completedIntegrationRepairStep(session as never,request as never)).toBe(scenario==='completed');
  } finally {f.close();}
});
