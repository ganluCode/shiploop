import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {createCommandService} from '../../../packages/core/src/application/command-service.ts';
import {createLocalOwnerPrincipal} from '../../../packages/core/src/ports/authorization.ts';
import {openBudgetFixture,NOW} from '../../helpers/p03-3/budget-fixture.ts';

it('persists and replays one cleanup result across concurrent requests and rejects key reuse',async()=>{
  const f=await openBudgetFixture();try{
    let calls=0;
    const service=createCommandService({atomicStore:f.atomic,nowUtcMs:()=>NOW,
      workspaceCleanup:async(input:any)=>{calls++;await Promise.resolve();return {...input,status:'cleaned',reason:'cleanup_succeeded'};}} as any);
    const owner=createLocalOwnerPrincipal();
    const input={schemaVersion:5,commandId:randomUUID(),issuedAt:new Date(NOW).toISOString(),operation:'workspace.cleanup',
      scope:{kind:'project',projectId:f.projectId},payload:{featureId:f.featureId,workspaceId:'workspace',expectedWorkspaceRevision:1}};
    const [first,second]=await Promise.all([service.submit(owner,input),service.submit(owner,input)]);
    expect(first.status).toBe('completed');expect(second).toMatchObject({status:'completed',replayed:true});
    expect(calls).toBe(1);
    const reopened=createCommandService({atomicStore:f.atomic,nowUtcMs:()=>NOW,
      workspaceCleanup:async()=>{throw new Error('replay must not run cleanup');}} as any);
    expect(await reopened.submit(owner,{...input,issuedAt:new Date(NOW+1000).toISOString()})).toMatchObject({status:'completed',replayed:true});
    await expect(service.submit(owner,{...input,payload:{...input.payload,workspaceId:'other'}})).rejects.toMatchObject({code:'conflict'});
    await expect(service.submit(owner,{...input,commandId:randomUUID(),payload:{...input.payload,force:true}})).rejects.toMatchObject({code:'invalid_input'});
    const reader={...owner,principalId:'reader',capabilities:new Set(['project.read'] as const)};
    await expect(service.submit(reader,input)).rejects.toMatchObject({code:'forbidden'});
    expect(calls).toBe(1);
  }finally{f.close();}
});
