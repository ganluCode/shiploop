import { beforeEach, expect, it, vi } from 'vitest';
import { assembleDagIntegration } from '../../../packages/core/src/adapters/dag-integration.ts';

const state = vi.hoisted(()=>({auth:null as any,source:null as any,observation:null as any,record:null as any,
  writers:[] as any[],authorize:vi.fn(),journalRead:vi.fn(),clock:100000,
  repairContext:null as any,candidate:null as any,consume:vi.fn()}));
vi.mock('../../../packages/core/src/adapters/integration-repair-context.ts',()=>({
  createIntegrationRepairContextService:()=>({read:async()=>state.repairContext}),
}));
vi.mock('../../../packages/core/src/adapters/fs/workspace-inspector.ts',()=>({
  createWorkspaceInspector:()=>({inspect:async()=>state.candidate}),
}));
vi.mock('../../../packages/core/src/adapters/sqlite/integration-repair-candidates.ts',()=>({
  createSqliteIntegrationRepairCandidates:()=>({read:()=>({blockedReason:null})}),
}));
vi.mock('../../../packages/core/src/application/integration-repair-consumer.ts',()=>({
  createIntegrationRepairConsumer:(deps:any)=>({consume:()=>state.consume(deps)}),
}));
vi.mock('../../../packages/core/src/adapters/sqlite/dag-integration-context.ts',async original=>({
  ...await original<any>(),createSqliteDagIntegrationContext:()=>({
    atomic:{transact:(_op:string,fn:any)=>fn({getGitOperation:()=>state.source})},
    authorize:()=>state.auth,resources:{},
  }),
}));
vi.mock('../../../packages/core/src/adapters/sqlite/git-integration-journal.ts',()=>({
  createSqliteGitIntegrationJournal:()=>({read:()=>state.observation}),
}));
vi.mock('../../../packages/core/src/adapters/sqlite/integration-repair-authorizations.ts',()=>({
  createSqliteIntegrationRepairAuthorizations:(_session:any,options:any)=>({
    read:()=>state.record,
    authorize:(_tx:any,request:any,fence:any)=>{
      const now=options.nowUtcMs();
      expect(request.budget.remainingRuntimeMs).toBeLessThanOrEqual(request.budget.deadlineUtcMs-now);
      state.authorize(request,fence);
      state.record={request,receipt:{repairId:request.repairId}};
      return state.record.receipt;
    },
  }),
}));

beforeEach(()=>{
  state.record=null;state.writers=[];state.clock=100000;state.authorize.mockClear();state.consume.mockReset();
  const plan={projectId:'project',phaseId:'phase',batchId:'batch',runId:'run',successorFeatureId:'feature',
    integrationId:'a'.repeat(64),inputDigest:'b'.repeat(64),mergeOrder:['parent'],predecessors:[]};
  state.source={status:'pending',intentDigest:'c'.repeat(64),intent:{operationId:plan.integrationId,projectId:'project',
    runId:'run',featureId:'feature',repoIdentity:'repo',expectedHead:'d'.repeat(40),worktreePath:'/data/integration',integrationPlan:plan}};
  state.observation={outcome:'blocked',reason:'merge_conflict',steps:[],workspace:{currentHead:'e'.repeat(40),
    facts:{unresolvedPaths:['docs/shared.md']}}};
  state.auth={row:{revision:7,owner_id:'owner',owner_version:1},intent:state.source.intent,current:{
    projectId:'project',feature:{id:'feature',revision:3},run:{id:'run',batchId:'batch',inputSnapshot:{},runTimeLimitMs:10000},
    batch:{id:'batch',scopeSnapshot:{},configSnapshot:{},budgetSnapshot:{batch:{}}},auth:{},binding:{},
    approval:{planDigest:'plan',checkPolicyDigest:'policy',currentDecision:{}},policy:{selectedCheckKeys:['tests']},
    deliveryPolicyDigest:'delivery',deadlineUtcMs:200000,predecessors:[],
  }};
});

function fixture() {
  const db={inTransaction:false,prepare:(sql:string)=>({get:()=>sql.includes('SELECT repair_id')
    ? state.record && {repair_id:state.record.request.repairId} : {id:'evidence'},all:()=>state.writers})};
  const recoverStop=vi.fn(async()=>({confirmed:true}));
  const wake=vi.fn();
  const service=assembleDagIntegration({session:{database:db,isOpen:()=>true} as never,dataRoot:'/data',
    artifacts:{} as never,files:{} as never,publisher:{publishArtifact:async()=>({artifact:{id:'intent',contentHash:'f'.repeat(64)}})} as never,
    processes:{recoverStop,start:vi.fn()} as never,lock:{} as never,runtimeFactory:vi.fn(),assertCanDispatch:vi.fn(),wake,
    nowUtcMs:()=>state.clock++});
  const input={projectId:'project',featureId:'feature',batchId:'batch',runId:'run',operationId:'a'.repeat(64),
    inputDigest:'b'.repeat(64),expectedRevision:3,commandId:'command',resolution:{expectedHead:'e'.repeat(40),files:[],gitAgent:true as const}};
  return {service,input,recoverStop,wake};
}

it('authorizes only observed conflict paths with one transaction time and replays without another grant',async()=>{
  const f=fixture();
  const first=await f.service.resolveConflicts(f.input);
  expect(first).toMatchObject({outcome:'repair_authorized',runtimeCalled:false});
  expect(state.authorize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({conflictFiles:['docs/shared.md'],
    writablePaths:['docs/shared.md'],budget:{remainingAttempts:1,remainingTokens:Number.MAX_SAFE_INTEGER,
      remainingRuntimeMs:10000,deadlineUtcMs:expect.any(Number)}}),{expectedRevision:7,ownerId:'owner',ownerVersion:1});
  expect(await f.service.resolveConflicts(f.input)).toEqual(first);
  expect(state.authorize).toHaveBeenCalledOnce();
});

it('rejects a stale feature revision without creating a repair grant',async()=>{
  const f=fixture();
  await expect(f.service.resolveConflicts({...f.input,expectedRevision:4})).rejects.toMatchObject({details:{reason:'resolution_identity_changed'}});
  expect(state.authorize).not.toHaveBeenCalled();
});

it.each(['active','unknown'])('rejects an %s writer before authorizing GitAgent',async mode=>{
  const f=fixture();state.writers=[{launch_id:'writer',process_identity:'{}'}];
  if(mode==='active')f.recoverStop.mockResolvedValue({confirmed:false});else f.recoverStop.mockRejectedValue(new Error('unknown process'));
  await expect(f.service.resolveConflicts(f.input)).rejects.toThrow();
  expect(state.authorize).not.toHaveBeenCalled();
});

it('commits an intermediate repaired merge before checking code from later frozen parents',async()=>{
  const f=fixture();
  state.source.intent.integrationPlan.mergeOrder=['parent','later'];
  state.record={request:{source:{operationId:state.source.intent.operationId}},receipt:{operationId:state.source.intent.operationId}};
  state.repairContext={baseline:{canonicalPath:'/data/integration'},before:{repository:{headCommit:'e'.repeat(40)}}};
  state.candidate={complete:true,conflictMarkerPaths:[],contents:{tracked:[
    {path:'docs/shared.md',state:'present',digest:'f'.repeat(64)},
  ]}};
  const attempt={projectId:'project',runId:'run',operationId:state.source.intent.operationId,
    request:{featureId:'feature',parentBatchId:'batch',conflictFiles:['docs/shared.md']},
    stoppedAtUtcMs:100001};
  state.consume.mockImplementation(async({onCandidate}:any)=>{
    await onCandidate({status:'modified',changedPaths:['docs/shared.md']},attempt);
    return {outcome:'candidate',replayed:false,attempt};
  });
  const resolve=vi.spyOn(f.service,'resolveConflicts').mockResolvedValue({outcome:'resolved',
    operationId:state.source.intent.operationId,runId:'run',commit:undefined,runtimeCalled:false});
  await expect(f.service.consumeRepairRuntime('project','repair',{
    projectId:'project',repairId:'repair',attemptId:'attempt',ownerId:'owner',hostInstanceId:'host',executionVersion:1,
  })).resolves.toMatchObject({outcome:'candidate'});
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({projectId:'project',featureId:'feature',
    runId:'run',batchId:'batch',expectedRevision:3,inputDigest:'b'.repeat(64),
    resolution:{expectedHead:'e'.repeat(40),files:[{path:'docs/shared.md',contentHash:'f'.repeat(64)}]}}));
});
