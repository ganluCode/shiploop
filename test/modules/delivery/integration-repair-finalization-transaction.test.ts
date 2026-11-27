import { beforeEach, expect, it, vi } from 'vitest';
import { createIntegrationRepairFinalizationService } from '../../../packages/core/src/application/integration-repair-finalization.ts';

const state=vi.hoisted(()=>({commit:null as any,context:null as any,authorization:null as any}));
vi.mock('../../../packages/core/src/application/controlled-git-commit.ts',()=>({
  createControlledGitCommitService:(deps:any)=>{
    state.commit=deps;
    return {commit:(request:any)=>deps.transact(()=>{
      const authorization=deps.readAuthorization(request);
      deps.integrationResources.read(request,{});
      return authorization;
    })};
  },
}));
vi.mock('../../../packages/core/src/application/integration-repair-commit-authorization.ts',()=>({
  createIntegrationRepairCommitAuthorization:()=>state.authorization,
}));
vi.mock('../../../packages/core/src/application/git-agent-candidate-finalization.ts',()=>({
  createGitAgentCandidateFinalizationService:(deps:any)=>({finalize:async()=>{
    await deps.verify({baseline:{},request:state.context.repair.request});
    deps.readAuthorization(state.context);
    await deps.commit.commit({projectId:'project',operationId:'operation'});
    return {outcome:'succeeded',operation:null,successorUnlocked:false};
  }}),
}));

beforeEach(()=>{
  state.authorization={intent:{projectId:'project',operationId:'operation',expectedFeatureRevision:4}};
  state.context={repair:{request:{projectId:'project',repairId:'repair',source:{inputDigest:'digest'}},attempts:[]},attempt:{id:'attempt'},
    baseline:{},inspection:{},facts:{},commitPaths:[]};
});

it.each(['current','repair_changed','revision_changed','authorization_changed'])('rechecks %s inside the existing commit transaction',async scenario=>{
  const tx={marker:'commit-transaction'};
  let inside=false;
  const requireTransaction=(given:unknown)=>{
    if(inside && given!==tx)throw new Error('nested transaction');
  };
  const reads=vi.fn((_project:string,_repair:string,given?:unknown)=>{
    requireTransaction(given);
    return inside && scenario==='repair_changed'?{...state.context.repair,blockedReason:'identity_or_lock'}:state.context.repair;
  });
  const revision=vi.fn((_repair:unknown,given?:unknown)=>{
    requireTransaction(given);return inside && scenario==='revision_changed'?5:4;
  });
  const current=vi.fn((_repair:unknown,_operation:unknown,given?:unknown)=>{
    requireTransaction(given);return !(inside && scenario==='authorization_changed');
  });
  const resources=vi.fn((_request:unknown,_identity:unknown,given?:unknown)=>{requireTransaction(given);return {};});
  const service=createIntegrationRepairFinalizationService({
    atomic:{transact:(_op:string,callback:any)=>{inside=true;try{return callback(tx);}finally{inside=false;}}},
    repair:{read:reads},expectedFeatureRevision:revision,assertCurrent:current,
    integrationResources:{read:resources},
    driver:{open:()=>({mergeHeads:async()=>['parent']})},
    readSource:()=>({}),readVerification:()=>({inputDigest:'digest',resultRef:{id:'result',digest:'digest'},planRef:{id:'plan',digest:'digest'}}),readSourcePlan:()=>({}),
  } as never);
  const result=service.finalize({projectId:'project',repairId:'repair',attemptId:'attempt'});
  if(scenario==='current') {
    await expect(result).resolves.toMatchObject({outcome:'succeeded'});
    expect(reads).toHaveBeenCalledWith('project','repair',tx);
    expect(revision).toHaveBeenCalledWith(state.context.repair,tx);
    expect(current).toHaveBeenCalledWith(state.context.repair,null,tx);
    expect(resources).toHaveBeenCalledWith({projectId:'project',operationId:'operation'},{},tx);
  } else await expect(result).rejects.toMatchObject({details:{reason:'authorization_not_current'}});
});
