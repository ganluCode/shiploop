/** Actual authenticated loopback Host transport over the supplied isolated Core. */
import type { CoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createHostLifecycleServer, createHostStopController, createIdleActivityGate, connectToHost } from '../../../packages/host/src/index.ts';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';
import { createIsolatedHostEnvironment, publishLoopbackDiscovery } from '../host/index.ts';
export async function openCoreLoopback(core: CoreApplication) {
  const environment=createIsolatedHostEnvironment({prefix:'shiploop-f12-loopback-'});
  const root=environment.dataRoot();const credential=environment.mintHostCredential(root.canonicalRoot);
  const stop=createHostStopController({activityGate:createIdleActivityGate(),getLifecycleState:()=> 'ready',setLifecycleState:()=>{},
    prepareTeardown:async()=>{},releaseAfterTeardown:async()=>{}});
  const server=createHostLifecycleServer({hostInstanceId:credential.hostInstanceId,dataRootIdentity:credential.dataRootIdentity,
    startedAt:new Date().toISOString(),pid:process.pid,authToken:credential.token,getLifecycleState:()=> 'ready',
    getActivities:()=>stop.getActivities(),stop,application:{principal:createLocalOwnerPrincipal(),
      commandService:core.commandService,queryService:core.queryService,commandReceiptsService:core.commandReceiptsService,
      onboardingService:core.onboardingService,baselineQueryService:core.baselineQueryService,baselineExecutionService:core.baselineExecutionService,
      planningQueryService:core.planningQueryService,getLifecycleState:()=> 'ready'}});
  try {
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve());});
    publishLoopbackDiscovery({canonicalRoot:root.canonicalRoot,port:(server.address() as {port:number}).port,
      hostInstanceId:credential.hostInstanceId,store:credential.store,token:credential.token});
    const client=await connectToHost({canonicalRoot:root.canonicalRoot});
    return {client,async close(){client.close();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await environment.dispose();}};
  }catch(error){server.closeAllConnections();server.close();await environment.dispose();throw error;}
}
