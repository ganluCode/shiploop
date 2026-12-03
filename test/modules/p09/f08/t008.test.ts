import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import * as host from '../../../../packages/host/src/runtime/index.ts';
import { createProcessBackedHarness } from '../../../../packages/core/src/adapters/process/harness-process.ts';
import { createWorkResourceStopVerifier } from '../../../../packages/core/src/application/work-resource-stop.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { CommandProcessHandle, CommandProcessResult } from '../../../../packages/core/src/ports/command-process.ts';
import type { HarnessHandle, HarnessCapabilities, HarnessAdapter } from '../../../../packages/core/src/ports/harness-runtime.ts';
import type { SecureHarnessRegistration } from '../../../../packages/host/src/runtime/secure-harness.ts';
import type { RuntimeAdapterDescriptor } from '../../../../packages/core/src/ports/runtime-registry.ts';
import type { WorkRuntimeFactory } from '../../../../packages/core/src/adapters/work-execution.ts';
const deferred = <T>() => { let resolve!: (v:T)=>void; const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve}; };
const digest='a'.repeat(64);
const caps:HarnessCapabilities={initialInput:'supported',cancel:'supported',stop:'supported',usage:'unsupported',permissions:{},isolation:{trusted_project:'supported'},recovery:{conversation:'unsupported',checkpoint:'unsupported'}};
const descriptor:RuntimeAdapterDescriptor={schemaVersion:1, runtimeId:'script',contractVersion:2,adapterVersion:'0.1.0',sdkVersion:'fixture-1',providers:[{providerId:'local',models:['deterministic']}],permissionGrants:[],isolationModes:['trusted_project']};
function fixture() {
 const ref=(purpose:string)=>({projectId:'project',artifactId:purpose,kind:'execution-input',purpose,version:1,contentHash:createHash('sha256').update('body').digest('hex'),sizeBytes:4,locator:purpose,mediaType:'text/plain',origin:{kind:'artifact'}});
 const request=validateRuntimeExecutionRequest({schemaVersion:1,projectId:'project',featureId:'feature',sessionId:'session',executionVersion:1,owner:{principalId:'owner',hostInstanceId:'host'},identity:{purpose:'work',runId:'run',taskId:'task',attemptId:'attempt'},invocationId:'invocation',strategy:{runtime:'script',provider:'local',model:'deterministic'},prompt:ref('prompt'),inputManifest:ref('manifest'),cwd:{root:'managed-work',relativePath:'attempt'},permissions:{grants:[],isolation:'trusted_project'},limits:{timeoutMs:5000,toolTimeoutMs:1000,maxEvents:100,maxOutputBytes:10000},recovery:{mode:'new'},workAccess:{schemaVersion:1,projectId:'project',runId:'run',taskId:'task',attemptId:'attempt',invocationId:'invocation',executionVersion:1,owner:{principalId:'owner',hostInstanceId:'host'},strategy:{runtime:'script',provider:'local',model:'deterministic'},permissions:{grants:[],isolation:'trusted_project'},grantId:'11111111-1111-4111-8111-111111111111',policyDigest:digest,authentication:{status:'ready',digest,sourceRef:'11111111-1111-4111-8111-111111111111',kind:'local_login'},resources:{digest,entries:[]}}});
 const binding={id:'binding',projectId:'project',canonicalPath:'/repo',gitCommonDir:'/repo/.git',repoIdentity:'repo',revision:1,bindingRevision:1,createdAtUtcMs:1,updatedAtUtcMs:1};
 const token={binding,authorizedRoot:'/work',canonicalPath:'/work/attempt',resourceKey:'workspace:key'};
 const observed={canonicalPath:'/work/attempt',gitCommonDir:'/repo/.git',repoIdentity:'repo',branch:'approved',directoryIdentity:{device:'1',inode:'2',birthtimeNs:'3'}};
 const identity={launchId:'launch',pid:42,processGroupId:42,startTime:'os'};
 const result=deferred<CommandProcessResult>(), stopped=deferred<{confirmed:boolean}>(),protocolStopped=deferred<any>(),runtimeResult=deferred<any>();
 const trace:string[]=[],events:any[]=[]; let runner:any;
 const processHandle:CommandProcessHandle={identity,output:{async *[Symbol.asyncIterator](){}},result:result.promise,stopped:stopped.promise,cancel:vi.fn(async()=>({accepted:true})),query:()=>({identity,state:'running',bufferedOutputBytes:0})};
 const start=vi.fn(async (_input:any,confirm:any)=>{trace.push('launch');await confirm(identity);return processHandle;});
 const recoverStop=vi.fn(async()=>({confirmed:true}));
 const resourceSnapshot:any={identity:{projectId:'project',attemptId:'attempt',owner:'owner',hostInstanceId:'host',executionVersion:1},invocationId:'invocation',processIdentity:identity,leases:(['global','project','workspace'] as const).map(resourceKind=>({id:resourceKind,createdAtUtcMs:1,updatedAtUtcMs:1,revision:1,projectId:'project',resourceKey:resourceKind,resourceKind,ownerKind:'attempt',owner:'attempt',hostInstanceId:'host',executionVersion:1,state:'held',leaseUntilUtcMs:Date.now()+5000,processIdentity:identity}))};
 const snapshot=vi.fn(()=>resourceSnapshot);
 const deadline=Date.now()+5000;
 const base={workspace:{request,identity:resourceSnapshot.identity,workspace:token,authority:{inspect:(v:unknown)=>{if(v!==token)throw Error();return token;},verify:async()=>token},workspaceRoots:{'managed-work':'/work'},expectedBranch:'approved',inspect:async()=>observed,currentRequest:async()=>request},capabilities:caps,environmentNames:[],resolve:async()=>{trace.push('resolve');return {request,prompt:'body',inputManifest:'body',cwd:'/work/attempt',environment:{}};},process:{process:{start},argv:['/trusted/runner'],executableIdentity:'trusted',inspectExecutable:async()=>({path:'/trusted/runner',identity:'trusted'}),confirm:async()=>{trace.push('confirm');return {launchId:'launch'};}},deadline:()=>deadline,resources:{snapshot,verifier:createWorkResourceStopVerifier({process:{recoverStop},finalize:async()=>true})},connect:async(_p:any,context:any,launch:any):Promise<HarnessHandle>=>{trace.push('connect');return {send:async()=>{runner=await launch.start({context,deadline,commandTimeoutMs:1000,maxOutputBytes:10000,onOutput:async()=>{}});return {accepted:true,reason:null};},cancel:async()=>({accepted:(await runner?.cancel())?.accepted??false,reason:null}),stop:async()=>{await runner?.stop();return protocolStopped.promise;},stopped:protocolStopped.promise,result:runtimeResult.promise,usage:async()=>null,events:{async *[Symbol.asyncIterator](){}}};}};
 const environmentPolicy={bindings:[],authorize:async()=>{trace.push('authorize');return {state:'ready' as const,environmentRefs:[],authentication:{kind:'local_login' as const,sourceRef:request.workAccess!.authentication.sourceRef,pluginId:null,environmentRefs:[]}};},resolve:async()=>undefined};
 const commands={policy:{policyDigest:digest,rules:[{executable:'/bin/echo',executableIdentity:'echo',argv:['ok'],approval:false}],protectedRoots:['/core']},inspectExecutable:async()=>({path:'/bin/echo',identity:'echo'}),inspectPaths:async()=>[],timeoutMs:1000,audit:{protectedValues:[],maxOutputBytes:10000,timeoutMs:1000,publish:(e:any)=>{events.push(e);},publishBody:async(input:any)=>{const chunks=[];for await(const c of input.content)chunks.push(Buffer.from(c));const body=Buffer.concat(chunks);return {status:'complete' as const,ref:{artifactId:'body',contentHash:createHash('sha256').update(body).digest('hex'),sizeBytes:body.length,locator:input.locator},observedBytes:body.length,retainedBytes:body.length,truncated:false,redacted:false,gapReasons:[]};},requestStop:()=>{trace.push('audit-stop');}}};
 const toolStart=vi.fn<SecureHarnessRegistration['toolStart']>(async()=>({...processHandle,result:Promise.resolve({exitCode:3,signal:null,reason:null,outputBytes:0,droppedOutputBytes:0,stop:{confirmed:true}})}));
 const registration: { -readonly [K in keyof SecureHarnessRegistration]: SecureHarnessRegistration[K] }={...base,environmentPolicy,commands,toolStart,native:{kind:'codex' as const,capabilities:{versionVerified:true,sandbox:true,commandInterception:true,trustedHook:true,allowedCommands:true},allowedCommands:[{executable:'/bin/echo',argv:['ok']}],verify:async(configuration:any)=>({configuration,hookLoaded:true})}};
 const options={descriptor,capabilities:caps,eventIdentityPrefix:()=> 'script',forRequest:async()=>registration};
 const context={capabilityCatalog:createStaticRuntimeCapabilityCatalog([{runtimeId:'script',providers:descriptor.providers,contractVersion:2,permissionGrants:[],isolationModes:['trusted_project']}]),workspaceRoots:{'managed-work':'/work'},reader:()=>undefined,commitCommandIdentity:async()=>({launchId:'launch'})} as Parameters<WorkRuntimeFactory>[0];
 const finish=()=>{result.resolve({exitCode:0,signal:null,reason:null,outputBytes:0,droppedOutputBytes:0,stop:{confirmed:true}});stopped.resolve({confirmed:true});};
 return {request,base,registration,options,context,trace,events,start,recoverStop,snapshot,resourceSnapshot,processHandle,protocolStopped,runtimeResult,finish,observed,toolStart};
}
afterEach(()=>vi.useRealTimers());
it('proves natural process stop independently of protocol stopped, breaking the verifier cycle',async()=>{
 const f=fixture(),bound=createProcessBackedHarness(f.base);const p=await bound.adapter.prepare(f.request),h=await bound.adapter.start(p);await h.send();f.finish();
 const proof=await Promise.race([h.stopped,new Promise(r=>setTimeout(()=>r('blocked-on-protocol'),50))]);expect(proof).toMatchObject({confirmed:true});
});
it('refuses successful protocol result until Core has independently verified every resource',async()=>{
 const f=fixture();f.recoverStop.mockResolvedValue({confirmed:false});const bound=createProcessBackedHarness(f.base);const p=await bound.adapter.prepare(f.request),h=await bound.adapter.start(p);await h.send();f.finish();f.runtimeResult.resolve({schemaVersion:1,terminal:'completed',reason:null,exitCode:0,signal:null,durationMs:1,usage:null,lastEventSequence:null});
 await expect(h.result).rejects.toMatchObject({reason:'harness_resources_stop_unknown'});expect(await h.stopped).toMatchObject({confirmed:false});
});
it('registers a v2 entry through the real WorkRuntimeFactory and wires all security stages',async()=>{
 const f=fixture();let tools:any;
 f.registration.connect=async(p:any,c:any,l:any,check:any,security:any)=>{tools=security;return f.base.connect(p,c,l);};
 const factory=host.createSecureHarnessWorkRuntimeFactory(f.options);const assembly=factory(f.context);const adapter=assembly.entries[0].adapter as HarnessAdapter;
 const p=await adapter.prepare(f.request);expect(f.start).not.toHaveBeenCalled();const h=await adapter.start(p);await h.send();
 expect(f.trace.indexOf('authorize')).toBeLessThan(f.trace.indexOf('connect'));expect(f.trace.indexOf('connect')).toBeLessThan(f.trace.indexOf('launch'));expect(f.trace).toContain('confirm');
 expect(Object.keys(tools)).toEqual(['configuration','createClaudeHook','executeProcess']);
 const e=await tools.executeProcess({invocationId:'invocation',commandId:'cmd',tool:'execute_command',cwd:'/work/attempt',executable:'/bin/echo',argv:['ok']});expect(e.exitCode).toBe(3);expect(f.events.map(e=>e.kind)).toEqual(['tool_started','tool_finished']);f.finish();expect(await h.stopped).toMatchObject({confirmed:true});
});
it.each(['environmentPolicy','commands','process','resources','workspace','native','toolStart','connect'] as const)('refuses missing trusted %s before protocol or process launch',async key=>{
 const f=fixture();delete (f.registration as any)[key];const a=host.createSecureHarnessWorkRuntimeFactory(f.options)(f.context).entries[0].adapter as HarnessAdapter;
 await expect(a.prepare(f.request)).rejects.toThrow();expect(f.trace).not.toContain('connect');expect(f.start).not.toHaveBeenCalled();
});
it.each(['sandbox','commandInterception','versionVerified','trustedHook'] as const)('rejects native capability gap %s before connect',async key=>{
 const f=fixture();Object.assign(f.registration.native.capabilities,{[key]:false});const a=host.createSecureHarnessWorkRuntimeFactory(f.options)(f.context).entries[0].adapter as HarnessAdapter;
 const p=await a.prepare(f.request);await expect(a.start(p)).rejects.toThrow();expect(f.trace).not.toContain('connect');expect(f.start).not.toHaveBeenCalled();
});
it('rejects hook drift and workspace drift before launch',async()=>{
 const f=fixture();Object.assign(f.registration.native,{verify:async(c:any)=>({configuration:{...c,cwd:'/other'},hookLoaded:true})});const a=host.createSecureHarnessWorkRuntimeFactory(f.options)(f.context).entries[0].adapter as HarnessAdapter;
 const p=await a.prepare(f.request);await expect(a.start(p)).rejects.toThrow();expect(f.start).not.toHaveBeenCalled();
 const g=fixture();const b=host.createSecureHarnessWorkRuntimeFactory(g.options)(g.context).entries[0].adapter as HarnessAdapter;const q=await b.prepare(g.request); g.observed.branch='drift';await expect(b.start(q)).rejects.toThrow();expect(g.start).not.toHaveBeenCalled();
});
it('rejects foreign prepared handles, mismatched runtime and unsupported isolation',async()=>{
 const f=fixture(),a=host.createSecureHarnessWorkRuntimeFactory(f.options)(f.context).entries[0].adapter as HarnessAdapter;
 await expect(a.prepare({...f.request,strategy:{...f.request.strategy,runtime:'other'}})).rejects.toThrow();
 await expect(a.prepare({...f.request,permissions:{grants:[],isolation:'unsupported'}})).rejects.toThrow();
 const p=await a.prepare(f.request);await expect(a.start({...p})).rejects.toThrow();expect(f.start).not.toHaveBeenCalled();
});
it('keeps native restrictions narrower than Core authority and denies unapproved commands without launch',async()=>{
 const f=fixture();let tools:any;Object.assign(f.registration.native,{allowedCommands:[]});f.registration.connect=async(p:any,c:any,l:any,check:any,security:any)=>{tools=security;return f.base.connect(p,c,l);};
 const a=host.createSecureHarnessWorkRuntimeFactory(f.options)(f.context).entries[0].adapter as HarnessAdapter,p=await a.prepare(f.request);await a.start(p);
 await expect(tools.executeProcess({invocationId:'invocation',commandId:'cmd',tool:'execute_command',cwd:'/work/attempt',executable:'/bin/echo',argv:['ok']})).rejects.toThrow();expect(f.toolStart).not.toHaveBeenCalled();
});
it('closes the tool facade when the protocol completes or the user cancels',async()=>{
 for(const action of ['result','cancel']){const f=fixture();let tools:any;f.registration.connect=async(p:any,c:any,l:any,_check:any,security:any)=>{tools=security;return f.base.connect(p,c,l);};
 const a=host.createSecureHarnessWorkRuntimeFactory(f.options)(f.context).entries[0].adapter as import('../../../../packages/core/src/ports/harness-runtime.ts').HarnessAdapter;
 const p=await a.prepare(f.request),h=await a.start(p);await h.send();f.finish();
 if(action==='cancel')await h.cancel();else {f.runtimeResult.resolve({schemaVersion:1,terminal:'completed',reason:null,exitCode:0,signal:null,durationMs:1,usage:null,lastEventSequence:null});await h.result;}
 await expect(tools.executeProcess({invocationId:'invocation',commandId:action,tool:'execute_command',cwd:'/work/attempt',executable:'/bin/echo',argv:['ok']})).rejects.toThrow();expect(f.toolStart).not.toHaveBeenCalled();
 }
});
it('rejects unregistered tool groups and requests cancellation through the existing process handle',async()=>{
 const f=fixture();let tools:any;const cancel=vi.fn(async()=>({accepted:true}));f.toolStart.mockImplementation(async()=>({...f.processHandle,identity:{...f.processHandle.identity,launchId:'unregistered',pid:43,processGroupId:43},cancel}));
 f.registration.connect=async(p:any,c:any,l:any,_check:any,security:any)=>{tools=security;return f.base.connect(p,c,l);};
 const a=host.createSecureHarnessWorkRuntimeFactory(f.options)(f.context).entries[0].adapter as import('../../../../packages/core/src/ports/harness-runtime.ts').HarnessAdapter;
 const p=await a.prepare(f.request);await a.start(p);
 await expect(tools.executeProcess({invocationId:'invocation',commandId:'foreign',tool:'execute_command',cwd:'/work/attempt',executable:'/bin/echo',argv:['ok']})).rejects.toThrow();expect(cancel).toHaveBeenCalledTimes(1);expect(f.trace).toContain('audit-stop');
});
it('stops a launched process if trusted protocol connection fails after launch',async()=>{
 const f=fixture();f.base.connect=async(_p:any,c:any,l:any)=>{await l.start({context:c,deadline:f.base.deadline(),commandTimeoutMs:1000,maxOutputBytes:10000,onOutput:async()=>{}});throw Error('private');};
 const bound=createProcessBackedHarness(f.base),p=await bound.adapter.prepare(f.request);await expect(bound.adapter.start(p)).rejects.toMatchObject({reason:'harness_protocol_connect_failed'});
 await vi.waitFor(()=>expect(f.processHandle.cancel).toHaveBeenCalledTimes(1));f.finish();
});
it('rejects successful protocol completion when output consumption was incomplete',async()=>{
 const f=fixture();Object.assign(f.processHandle,{output:{async *[Symbol.asyncIterator](){throw Error('private-output');}}});
 const bound=createProcessBackedHarness(f.base),p=await bound.adapter.prepare(f.request),h=await bound.adapter.start(p);await h.send();f.finish();
 f.runtimeResult.resolve({schemaVersion:1,terminal:'completed',reason:null,exitCode:0,signal:null,durationMs:1,usage:null,lastEventSequence:null});
 await expect(h.result).rejects.toMatchObject({reason:'harness_output_incomplete'});
});
