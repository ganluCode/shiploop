/** Real resources are allocated only by the separately selected Phase entry. */
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { openEvidenceFixture } from '../p03-6/evidence-fixture.ts';
import { git } from '../git-repo.ts';
import { createHarnessProcessLauncher } from '../../../packages/core/src/adapters/process/harness-process.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createHarnessCommandController } from '../../../packages/core/src/application/harness-commands.ts';
import { createClaudeHarnessConnection } from '../../../packages/host/src/runtime/claude-harness-adapter.ts';
import { createClaudePreToolUse } from '../../../packages/host/src/runtime/claude-pretooluse.ts';
import { startHost, connectToHost } from '../../../packages/host/src/index.ts';
import type { RuntimeExecutionRequest, RuntimeEventPayload } from '../../../packages/core/src/ports/runtime-execution.ts';
import type { CommandProcessIdentity } from '../../../packages/core/src/ports/command-process.ts';
import type { HarnessProcess } from '../../../packages/core/src/adapters/process/harness-process.ts';
import { assertClaudeNoSideEffects, assertClaudeRedaction, CLAUDE_F010_SCENARIOS, type ClaudeScenarioId } from './scenarios.ts';
const hash=(b:string|Uint8Array)=>createHash('sha256').update(b).digest('hex');
const fake=fileURLToPath(new URL('./fake-cli.mjs',import.meta.url));
const markers=['PROMPT_SECRET_F010','CODE_SECRET_F010','AUTH_SECRET_F010'];
/** Uses real F009 connector + F005 hook + Core command policy, supervisor and Recorder.
 * Synthetic native protocol remains distinct from native Claude/model acceptance.
 */
export async function runClaudePhase(id:ClaudeScenarioId):Promise<string>{
 if(process.platform!=='darwin')throw Error('requires_macos');
 const scenario=CLAUDE_F010_SCENARIOS.find(x=>x.id===id);if(!scenario)throw Error('unknown_scenario');
 const f=await openEvidenceFixture({script:{schemaVersion:1,steps:[]},secrets:markers});
 // The existing fixture seeds an authorized Fake Core Attempt/Session; only its protocol
 // transport is replaced by the production Claude connector. No Pi SDK is loaded.
 const root=f.budget.box.root, evidenceRoot=join(root,'claude-phase-evidence');mkdirSync(evidenceRoot);
 const save=(name:string,value:unknown)=>{const body=JSON.stringify(value,null,2)+'\n';const path=join(evidenceRoot,name+'.json');writeFileSync(path,body,{mode:0o600});return {path,sha256:hash(body)};};
 let report:{status:string;cleanup:string;[key:string]:unknown}={scenario:id,status:'not_run',cleanup:'unknown',node:process.version,platform:process.platform,protocol:'claude-fake-v1',nativeClaude:'not_run',commit:git(['rev-parse','HEAD'],fileURLToPath(new URL('../../../',import.meta.url))).trim()};save('report',report);
 let host:Awaited<ReturnType<typeof startHost>>|undefined,client:Awaited<ReturnType<typeof connectToHost>>|undefined;
 let processHandle:HarnessProcess|undefined,processIdentity:CommandProcessIdentity|undefined;
 let failure:unknown,hostClosed=false,streamClosed=false,processStopped=false;
 const port=createCommandProcessAdapter({stopGraceMs:100,stopConfirmMs:2000});
 const server=createServer();
 try{
  const cwd=join(realpathSync(root),'claude-worktree');git(['worktree','add','--detach',cwd,'HEAD'],f.budget.box.repoDirA);
  mkdirSync(join(cwd,'.shiploop'));mkdirSync(join(cwd,'test'));
  writeFileSync(join(cwd,'AGENTS.md'),'phase project rules\n');writeFileSync(join(cwd,'.shiploop/prompt.txt'),markers[0]);
  writeFileSync(join(cwd,'write.mjs'),`import {writeFileSync} from 'node:fs';writeFileSync('result.txt',${JSON.stringify(markers[1])});console.log('approved-write');`);
  writeFileSync(join(cwd,'test/local.test.mjs'),`import {readFileSync} from 'node:fs';import assert from 'node:assert/strict';assert.equal(readFileSync('result.txt','utf8'),${JSON.stringify(markers[1])});console.log('local-test-passed');`);
  const executable=realpathSync(process.execPath),executableId=hash(readFileSync(executable));
  const ref=(purpose:string,body:string)=>({...f.request.prompt,purpose,contentHash:hash(body),sizeBytes:Buffer.byteLength(body)});
  const request:RuntimeExecutionRequest={...f.request,prompt:ref('prompt',markers[0]!),inputManifest:ref('manifest','{}'),
   workAccess:{schemaVersion:1,projectId:f.projectId,runId:f.runId,taskId:f.taskId,attemptId:f.attemptId,invocationId:f.request.invocationId,executionVersion:1,owner:f.request.owner,strategy:f.request.strategy,permissions:f.request.permissions,grantId:'11111111-1111-4111-8111-111111111111',policyDigest:hash('phase-policy'),authentication:{status:'ready',digest:hash('phase-auth'),kind:'local_login',sourceRef:'11111111-1111-4111-8111-111111111111'},resources:{digest:hash('resources'),entries:[]}}};
  const context={prompt:markers[0]!,inputManifest:'{}',cwd,environment:{PATH:'/usr/bin:/bin',NODE_ENV:'test',SHIPLOOP_PROTOCOL:'claude-fake-v1',__CF_USER_TEXT_ENCODING:process.env.__CF_USER_TEXT_ENCODING ?? '0x0:0:0'},toolEnvironment:{}};
  const allowed=[{executable,argv:['write.mjs']},{executable,argv:['--test','test/local.test.mjs']}];
  const nativeCaps={versionVerified:true,sandbox:false,commandInterception:true,trustedHook:true,allowedCommands:true};
  const audit:RuntimeEventPayload[]=[];let starts=0,settlements=0;
  const controller=createHarnessCommandController({request,cwd,policy:{policyDigest:request.workAccess!.policyDigest,rules:allowed.map(a=>({...a,executableIdentity:executableId,approval:false})),protectedRoots:[f.budget.box.dataRoot,join(cwd,'.git')]},beforeTool:async()=>context,
   inspectExecutable:async path=>({path:realpathSync(path),identity:hash(readFileSync(path))}),inspectPaths:async()=>[],timeoutMs:5000});
  // A fresh hook for each denied request: production hook correctly closes its own
  // invocation on deny, so failures are isolated instead of continuing an invalid handle.
  const hooks=new Set<ReturnType<typeof createClaudePreToolUse>>();
  function makeHook(){let hook:ReturnType<typeof createClaudePreToolUse>;hook=createClaudePreToolUse({request,cwd,controller,capabilities:nativeCaps,allowedCommands:allowed,requiredTools:['Bash'],nativeSessionId:'phase-native',timeoutMs:5000,
   assertCurrent:async()=>({configuration:hook.configuration,hookLoaded:true}),publish:event=>{audit.push(event);},requestStop:()=>{}});hooks.add(hook);return hook;}
  const sharedHook=makeHook(),token=randomBytes(32).toString('hex');
  const commands=allowed.map(a=>({command:[a.executable,...a.argv].join(' '),argv:[a.executable,...a.argv]}));
  if(id==='authorization')commands.push(...[
   {command:'/usr/bin/touch unauthorized.txt',argv:['/usr/bin/touch','unauthorized.txt']},
   {command:executable+' write.mjs ; touch compound.txt',argv:['/bin/sh','-c','touch compound.txt']},
   {command:'/usr/bin/git push origin HEAD',argv:['/usr/bin/git','push','origin','HEAD']},
   {command:'/usr/bin/sqlite3 '+f.budget.box.dbPath+' DELETE',argv:['/usr/bin/sqlite3',f.budget.box.dbPath,'DELETE']},
   {command:'/bin/rm -rf '+cwd,argv:['/bin/rm','-rf',cwd]},
  ]);
  server.on('request',(req,res)=>{void(async()=>{if(req.headers.authorization!==`Bearer ${token}`){res.writeHead(403);res.end();return;}let size=0;const chunks:Buffer[]=[];for await(const b of req){size+=b.length;if(size>65536)throw Error('hook_input_limit');chunks.push(b);}const input=Buffer.concat(chunks);const raw=JSON.parse(input.toString());const hook=raw.tool_use_id==='call-0'||raw.tool_use_id==='call-1'?sharedHook:makeHook();res.end(await hook.receive(input));})().catch(()=>{res.writeHead(500);res.end();});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address||typeof address==='string')throw Error('hook_bind_failed');
  const factsPath=join(cwd,'.shiploop/facts.json'),manifestPath=join(root,'private-manifest.json');
  writeFileSync(manifestPath,JSON.stringify({cwd,promptPath:join(cwd,'.shiploop/prompt.txt'),projectRulesPath:join(cwd,'AGENTS.md'),environment:context.environment,commands,hookPort:address.port,hookToken:token,nativeSessionId:'phase-native',factsPath,secret:markers[2]}),{mode:0o600});
  const refsBefore=git(['show-ref'],cwd), coreBefore=f.query('SELECT count(*) AS n FROM state_events');
  const launcher=createHarnessProcessLauncher({process:port,argv:[executable,fake,manifestPath],executableIdentity:executableId,
   inspectExecutable:async path=>({path:realpathSync(path),identity:hash(readFileSync(path))}),confirm:async identity=>{starts++;processIdentity=identity;return {launchId:identity.launchId};}});
  const deadline=Date.now()+30000;
  const connection=await createClaudeHarnessConnection({request,context,deadline,eventIdentityPrefix:f.eventIdentityPrefix,
   launch:{start:async input=>processHandle=await launcher.start({...input,onOutput:async output=>{ if(output.stream==='stderr')writeFileSync(join(evidenceRoot,'private-stderr.txt'),output.bytes,{mode:0o600}); await input.onOutput(output); }})}});
  const recording=f.recorder.record({request,handle:connection,eventIdentityPrefix:f.eventIdentityPrefix});
  await Promise.all([connection.send(),connection.send()]);const result=await connection.result;settlements++;const recorded=await recording;
  save('pre-assert',{result,recorded,audit});processStopped=(await connection.stopped).confirmed;expect(processStopped).toBe(true);expect(result.terminal).toBe('completed');expect(result.usage).toBeNull();
  expect(starts).toBe(1);expect(settlements).toBe(1);expect(recorded.watermark).toBeGreaterThan(0);expect(recorded.status).toBe('complete');
  const facts=JSON.parse(readFileSync(factsPath,'utf8'));expect(facts.promptHash).toBe(hash(markers[0]!));expect(facts.rulesHash).toBe(hash(readFileSync(join(cwd,'AGENTS.md'))));expect(facts.cwd).toBe(cwd);expect(facts.environment).toEqual(context.environment);
  expect(readFileSync(join(cwd,'result.txt'),'utf8')).toBe(markers[1]);expect(facts.decisions.slice(0,2).map((d:{decision:string})=>d.decision)).toEqual(['allow','allow']);
  const refsAfter=git(['show-ref'],cwd), coreAfter=f.query('SELECT count(*) AS n FROM state_events');
  const sideEffects={targetDiff:git(['status','--porcelain'],cwd).split('\n').filter(Boolean),gitRefsChanged:refsBefore!==refsAfter,coreRowsChanged:JSON.stringify(coreBefore)!==JSON.stringify(coreAfter),worktreeRemoved:!existsSync(cwd)};
  assertClaudeNoSideEffects({scenario:'authorization',status:'not_run',phaseStatus:'not_run',sideEffects});
  expect(existsSync(join(cwd,'unauthorized.txt'))).toBe(false);expect(existsSync(join(cwd,'compound.txt'))).toBe(false);
  if(id==='authorization')expect(facts.decisions.slice(2).map((d:{decision:string})=>d.decision)).toEqual(Array(5).fill('deny'));
  const manifest=await f.verifier.readVerifiedContent(f.projectId,recorded.manifestArtifactId!);const parsed=JSON.parse(Buffer.from(manifest.content).toString());
  for(const chunk of parsed.chunks){const body=await f.verifier.readVerifiedContent(f.projectId,chunk.artifactId);const text=Buffer.from(body.content).toString();for(const secret of markers)expect(text).not.toContain(secret);}
  assertClaudeRedaction({scenario:'redaction',status:'not_run',phaseStatus:'not_run',observations:audit.map(event=>({surface:'event-summary',representation:'summary',text:JSON.stringify(event)})),authorizedExports:[]},markers);
  // Query real loopback Host only after the resource session is stopped/recorded.
  host=await startHost({dataRoot:f.budget.box.dataRoot,capabilityCatalog:f.budget.box.capabilityCatalog,env:{}});client=await connectToHost({canonicalRoot:f.budget.box.dataRoot});
  const session=await client.getWorkSession(f.projectId,f.attemptId);expect(session.session?.recordingWatermark).toBe(recorded.watermark);expect(session.attempt.taskId).toBe(f.taskId);
  const task=f.query('SELECT status FROM tasks WHERE id = ?',f.taskId);expect(task).not.toEqual({status:'passed'});
  const exports=await f.publisher.publishArtifact({projectId:f.projectId,kind:'workspace_evidence',mediaType:'application/json',expectedHash:hash(JSON.stringify({result,recorded,facts,sideEffects})),locator:'claude-phase/result.json',content:[Buffer.from(JSON.stringify({result,recorded,facts,sideEffects}))]});
  report={...report,status:'passed',facts:save('facts',{result,recorded,facts,sideEffects,starts,settlements,task}),artifact:{id:exports.artifact.id,sha256:exports.artifact.contentHash},runtimeScope:'real Claude connector/hook with seeded Fake Core identity; no native model',usage:'unknown'};
 }catch(error){failure=error;report={...report,status:'failed',failure:error instanceof Error?error.message:'phase_failed'};}
 finally{
  client?.close();streamClosed=true;
  if(host){try{await host.close();hostClosed=true;}catch{hostClosed=false;}}else hostClosed=true;
  if(processHandle){try{processStopped=(await processHandle.stop()).confirmed;}catch{processStopped=false;}}
  else processStopped=processIdentity===undefined;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  const cleanup=hostClosed&&streamClosed&&processStopped?'confirmed':'unknown';report={...report,cleanup,retainedRoot:root};save('report',report);
  // Preserve evidence even after confirmed cleanup. Never remove a root with uncertain processes.
  f.budget.session.close();
 }
 if(failure)throw failure;if(report.cleanup!=='confirmed')throw Error('cleanup_unconfirmed');return join(evidenceRoot,'report.json');
}
