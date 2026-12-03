/** Explicit Phase driver: public commands, real Core/Git/SQLite and an offline scripted adapter. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { createFakeRuntimeGate, createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { openF007Fixture, F007_NOW_BASE } from '../planning/p05-1-f007-fixture.ts';
import { git } from '../git-repo.ts';
import type { RuntimeAdapter } from '../../../packages/core/src/ports/runtime-execution.ts';
import type { RuntimeExecutionRequest } from '../../../packages/core/src/ports/runtime-execution.ts';
import { createLegacyHarnessBridge } from '../../../packages/core/src/application/legacy-harness-bridge.ts';
import { validateEvidence, type Identity } from './scenarios.ts';
import { openCoreLoopback } from './query-host.ts';
export async function runPlannerScenario(runtime: 'pi'|'codex_cli'|'claude_code', directory: string) {
  const providers = [{ providerId: 'test-provider', models: ['fake-model'] }];
  const route = { runtime, provider: 'test-provider', model: 'fake-model' };
  const gate = createFakeRuntimeGate();
  const requests: RuntimeExecutionRequest[] = [];
  const fake = createFakeWorkRuntimeFactory({ providers, gates: { submit: gate }, script: {
    schemaVersion: 1, steps: [{op:'message',role:'assistant',text:'offline planner'}, {op:'await_gate',name:'submit'}],
  } });
  const f = await openF007Fixture({ prefix: `shiploop-f12-planner-${runtime}-`, skipSeedWorkspace: true,
    plannerRoute: route,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{runtimeId:runtime,providers,contractVersion:1,permissionGrants:[],isolationModes:['trusted_project']}]),
    workRuntimeFactory(context) {
      const assembly = fake(context);
      return { ...assembly, entries: assembly.entries.map(entry => {
        const adapter = { async start(request: RuntimeExecutionRequest) {
          requests.push(structuredClone(request));return (entry.adapter as RuntimeAdapter).start(request);
        } };
        return { ...entry, descriptor: { ...entry.descriptor, runtimeId: runtime, adapterVersion: 'offline-f12-1' },
          adapter, bridge: createLegacyHarnessBridge({source:adapter,capabilities:entry.capabilities!}) };
      }) };

    },
  });
  let loopback: Awaited<ReturnType<typeof openCoreLoopback>> | undefined;
  mkdirSync(directory,{recursive:true});
  const save = (name:string,value:unknown) => { const body=JSON.stringify(value,null,2)+'\n';writeFileSync(join(directory,name+'.json'),body);return {kind:name,ref:name+'.json',sha256:createHash('sha256').update(body).digest('hex')}; };
  save('result',{status:'not_run',runtime,paidModelCalls:0});
  try {
    loopback = await openCoreLoopback(f.core);
    await f.core.workExecution.scan();
    await f.waitForExecutingState();
    const published = await f.submitCandidate(f.candidateBody());
    save('candidate-submit', published);
    expect(published).toMatchObject({status:'completed'});
    gate.release();
    await expect.poll(()=>f.query('SELECT status FROM runs WHERE id=?',f.planningRunId),{timeout:15000}).toMatchObject({status:'succeeded'});
    const candidate=await loopback.client.getPlanningCandidate(f.projectId,f.candidateId);
    expect(candidate.candidate.state).toBe('published');
    expect(requests).toHaveLength(1);expect(requests[0]!.strategy).toMatchObject(route);
    expect(f.query('SELECT status,plan_status FROM features WHERE id=?',f.featureId)).toMatchObject({status:'draft',plan_status:'draft'});
    expect(f.query("SELECT COUNT(*) AS n FROM runs WHERE purpose='execute'")).toEqual({n:0});
    const feature=f.query('SELECT revision FROM features WHERE id=?',f.featureId);
    const digest=(published as {result:{candidateDigest:string}}).result.candidateDigest;
    const approval=await loopback.client.decidePlanningCandidate({projectId:f.projectId,candidateId:f.candidateId,candidateDigest:digest,
      decision:'approve',reason:'isolated offline Phase',expectedRevision:Number(feature.revision)},{issuedAt:new Date(F007_NOW_BASE).toISOString()});
    expect(approval).toMatchObject({status:'completed'});
    expect(f.query('SELECT plan_status FROM features WHERE id=?',f.featureId)).toMatchObject({plan_status:'approved'});
    const artifacts=f.session.database.prepare('SELECT id,content_hash,size_bytes FROM artifacts ORDER BY id').all();
    const refs=[save('request',requests),save('workspace',{path:f.planningWorkspacePath,head:git(['rev-parse','HEAD'],f.planningWorkspacePath).trim()}),
      save('artifact',{candidate,artifacts}),save('receipt',{published,approval}),save('approval-gate',{before:'draft',after:'approved',codingStarts:0}),
      save('sqlite',{attempts:f.session.database.prepare('SELECT id,input_digest,status FROM attempts').all(),budget:f.query('SELECT runtime_starts FROM execution_batches')})];
    const identity:Identity={sha:git(['rev-parse','HEAD'],process.cwd()).trim(),node:process.version,adapter:'offline-f12-1',
      scenario:`planner-${runtime}`,runId:f.planningRunId,inputDigest:requests[0]!.prompt.contentHash,
      configDigest:createHash('sha256').update(JSON.stringify(route)).digest('hex')};
    const evidence={status:'passed' as const,identity,facts:refs};
    validateEvidence(evidence,identity,ref=>readFileSync(join(directory,ref)));
    save('result',{...evidence,paidModelCalls:0,phaseAccepted:false,productionProviderValidation:'not_run'});
  } catch(error) {save('result',{status:'failed',runtime,reason:error instanceof Error?error.message:'unknown'});throw error;}
  finally {gate.release();await loopback?.close();await f.close();}
}
