import { expect, it } from 'vitest';
import { computeFeatureCheckPolicyDigest } from '../../../packages/core/src/ports/plan-approval-verification.ts';
import { resolveCurrentCheckPolicyDigest, verifyFeaturePlanApprovalInTransaction } from '../../../packages/core/src/application/plan-approval-verification.ts';
import type { VerificationPolicyV2 } from '../../../packages/core/src/ports/settings-schema.ts';
import { openBudgetFixture, BUDGET, NOW } from '../../helpers/p03-3/budget-fixture.ts';
import { createSqliteTaskDagStore } from '../../../packages/core/src/adapters/sqlite/task-dag-store.ts';
import { evaluateTaskDag } from '../../../packages/core/src/application/task-dag.ts';

function policy(featureId: string): VerificationPolicyV2 {
  const check = (checkKey: string, scope: 'task' | 'module', requirementRefs: string[]) => ({checkKey,scope,kind:'command' as const,
    argv:['node','tests.ts'],cwdRef:null,environmentRef:null,timeout:1000,required:true,requirementRefs});
  return { requireChecksBeforeDone:true, checkDefinitions:[check('local-task','task',['t-1']),check('local-feature','module',[]),
    check('peer-task','task',['peer-task-id']),check('peer-feature','module',[])],
    featureChecksByFeature:{[featureId]:['local-feature'],peer:['peer-feature']},
    fullFallback:{checkRefs:['local-task','local-feature','peer-task','peer-feature']} };
}

it('isolates another Feature checks but retains relevant commands and shared requirements', () => {
  const initial=policy('f-local'), scope={featureId:'f-local',taskIds:['t-1']};
  const peer=structuredClone(initial);
  (peer.checkDefinitions![2].argv as string[])[1]='peer-changed.ts';
  expect(computeFeatureCheckPolicyDigest(peer,scope)).toBe(computeFeatureCheckPolicyDigest(initial,scope));
  const local=structuredClone(initial);
  (local.checkDefinitions![0].argv as string[])[1]='local-changed.ts';
  expect(computeFeatureCheckPolicyDigest(local,scope)).not.toBe(computeFeatureCheckPolicyDigest(initial,scope));
  expect(computeFeatureCheckPolicyDigest({...initial,requireChecksBeforeDone:false},scope))
    .not.toBe(computeFeatureCheckPolicyDigest(initial,scope));
});

it.each([false,true])('keeps %s legacy approval evidence across unrelated settings changes and rejects relevant changes', async legacy => {
  const f=await openBudgetFixture();
  try {
    const scope={kind:'project',projectId:f.projectId};
    let revision=0;
    const save=async (verification:VerificationPolicyV2) => {
      const receipt=await f.submit(revision===0?'settings.project.create':'settings.project.update',
        {schemaVersion:2,policies:{verification}}, {scope,...(revision?{expectedRevision:revision}:{})});
      expect(receipt.status,JSON.stringify(receipt)).toBe('completed'); revision++;
    };
    const initial=policy(f.featureId);
    await save(initial);
    const feature=f.session.database.prepare('SELECT revision,plan_digest FROM features WHERE id=?').get(f.featureId) as {revision:number;plan_digest:string};
    const approved=await f.submit('feature.plan.decide',{featureId:f.featureId,planDigest:feature.plan_digest,decision:'approve'},
      {scope,expectedRevision:feature.revision});
    expect(approved.status,JSON.stringify(approved)).toBe('completed');
    if(approved.status!=='completed')throw new Error('approval missing');
    const row=f.session.database.prepare('SELECT id,check_policy_digest FROM approvals WHERE subject_id=? ORDER BY rowid DESC LIMIT 1')
      .get(f.featureId) as {id:string;check_policy_digest:string};
    if(legacy){
      // Temporary upgraded-library fixture: preserve an original v1 whole-policy approval.
      row.check_policy_digest=computeFeatureCheckPolicyDigest(initial);
      f.session.database.prepare('UPDATE approvals SET check_policy_digest=? WHERE id=?').run(row.check_policy_digest,row.id);
    }
    const verify=()=>f.services.atomic.transact('test.scope.verify',tx=>verifyFeaturePlanApprovalInTransaction(tx,f.projectId,f.featureId));
    expect(verify().validity.valid).toBe(true);
    const {maxTokenTotal:_tokens,maxCostTotal:_cost,...limits}=BUDGET.batch;
    const budget={batch:limits,run:BUDGET.run};
    const preview=await f.services.preview.previewExecution(f.projectId,{featureIds:[f.featureId],budget});
    expect(preview.status).toBe('ready');
    const started=await f.submit('execution.start',{featureIds:[f.featureId],budget,previewDigest:preview.previewDigest},{scope});
    expect(started.status,JSON.stringify(started)).toBe('accepted');
    if(started.status!=='accepted'||!('runId' in started))throw new Error('run missing');
    const dag=()=>evaluateTaskDag(createSqliteTaskDagStore(f.session).readTaskDagView(f.projectId,started.runId),NOW);
    expect(dag().reason).toBe('ready');
    const unrelated=structuredClone(initial); (unrelated.checkDefinitions![2].argv as string[])[1]='peer-new.ts';
    await save(unrelated);
    expect(verify()).toMatchObject({checkPolicyDigest:row.check_policy_digest,validity:{valid:true,currentDecisionId:row.id}});
    expect(dag().reason).toBe('ready');
    expect(f.session.database.prepare('SELECT check_policy_digest FROM approvals WHERE id=?').get(row.id))
      .toEqual({check_policy_digest:row.check_policy_digest});
    const relevant=structuredClone(unrelated); (relevant.checkDefinitions![0].argv as string[])[1]='local-new.ts';
    await save(relevant);
    expect(verify().validity).toMatchObject({valid:false,reason:'check_policy_changed'});
    expect(dag().reason).toBe('waiting_approval');
    expect(f.session.database.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:1});
    expect(f.session.database.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({n:0});
  } finally { f.close(); }
});

it('never treats an unknown old digest as compatible evidence', () => {
  const current=policy('f-local');
  const scope={featureId:'f-local',taskIds:['t-1'],planDigest:'a'.repeat(64),
    decisions:[{id:'old',subjectDigest:'a'.repeat(64),checkPolicyDigest:'b'.repeat(64),status:'approved' as const}]};
  expect(resolveCurrentCheckPolicyDigest(null,{scopeRevision:1,payload:{schemaVersion:2,policies:{verification:current}}},scope))
    .toBe(computeFeatureCheckPolicyDigest(current,scope));
});
