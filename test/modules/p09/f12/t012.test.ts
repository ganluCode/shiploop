import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { F012_SCENARIOS, F012_PHASE_INDEX_PATH } from '../../../helpers/harness-config-f012/matrix.ts';
import { INTEGRATION_SCENARIOS, executeScenarioPlan, hash, validateEvidence, type Identity, type ScenarioEvidence } from '../../../helpers/harness-integration/scenarios.ts';
const identity: Identity = {sha:'a'.repeat(40),node:'v22.19.0',adapter:'offline-f12-1',inputDigest:'b'.repeat(64),configDigest:'c'.repeat(64),scenario:'push-enabled',runId:'isolated-run'};
const body=Buffer.from('saved independent evidence');
const evidence=():ScenarioEvidence=>({identity:{...identity},status:'passed',facts:INTEGRATION_SCENARIOS.find(s=>s.id===identity.scenario)!.facts.map(kind=>({kind,ref:kind+'.json',sha256:hash(body)}))});
describe('P09-12 reusable normal-chain Phase assembly (Task-local only)',()=>{
  it('delivers the registered freeze entry and independent planning/chain entries without declaring Phase acceptance',()=>{
    expect(F012_SCENARIOS.some(s=>s.id==='FREEZE-SESSION-A-TASK-B')).toBe(true);
    const index=JSON.parse(readFileSync(F012_PHASE_INDEX_PATH,'utf8'));
    expect(index.phase_status).toBe('not_run');
    for(const project of index.projects) for(const target of project.tests) expect(existsSync(target.file),target.file).toBe(true);
    expect(INTEGRATION_SCENARIOS.filter(s=>s.group==='planning').map(s=>s.id)).toEqual(['planner-pi','planner-codex_cli','planner-claude_code']);
    for(const scenario of INTEGRATION_SCENARIOS){expect(scenario.status).toBe('not_run');expect(existsSync(scenario.entry)).toBe(true);}
  });
  it('loads reusable drivers without opening resources',async()=>{
    expect(typeof (await import('../../../helpers/harness-integration/planning-phase.ts')).runPlannerScenario).toBe('function');
    expect(typeof (await import('../../../helpers/harness-integration/configuration-phase.ts')).runConfigurationFreezeScenario).toBe('function');
  });
  it('validates exact tested identity and independently hashed evidence references',()=>{
    expect(()=>validateEvidence(evidence(),identity,()=>body)).not.toThrow();
    for(const key of ['sha','node','adapter','inputDigest','configDigest','scenario','runId'] as const){
      const changed=evidence();(changed.identity as unknown as Record<string,string>)[key]='stale';
      expect(()=>validateEvidence(changed,identity,()=>body)).toThrow('scenario_identity_mismatch');
    }
  });
  it('rejects missing, altered and unavailable evidence from every required resource class',()=>{
    for(const fact of evidence().facts){const missing=evidence();missing.facts=missing.facts.filter(f=>f.kind!==fact.kind);
      expect(()=>validateEvidence(missing,identity,()=>body)).toThrow('scenario_fact_missing_or_changed');}
    expect(()=>validateEvidence(evidence(),identity,()=>Buffer.from('changed'))).toThrow('scenario_fact_missing_or_changed');
    expect(()=>validateEvidence(evidence(),identity,()=>{throw Error('missing-file');})).toThrow('missing-file');
  });
  it('rejects one evidence reference reused for different resource classes',()=>{
    const reused=evidence(); reused.facts[1]!.ref=reused.facts[0]!.ref;
    expect(()=>validateEvidence(reused,identity,()=>body)).toThrow('scenario_fact_missing_or_changed');
  });
  it.each(['not_run','failed'] as const)('does not reuse %s as passed',status=>{
    expect(()=>validateEvidence({...evidence(),status},identity,()=>body)).toThrow('scenario_not_passed');
  });
  it('propagates failure while retaining unexecuted cases and never launching later resources',async()=>{
    const execute=vi.fn(async(id:string)=>{if(id==='push-enabled')throw Error('verification failed');});
    const error=await executeScenarioPlan(['planner-pi','push-enabled','no-change'],execute).catch(e=>e);
    expect(error.results).toEqual([{id:'planner-pi',status:'passed'},{id:'push-enabled',status:'failed'},{id:'no-change',status:'not_run'}]);
    expect(execute.mock.calls.map(a=>a[0])).toEqual(['planner-pi','push-enabled']);
  });
  it('rejects unknown/duplicate plans before any execution',async()=>{
    const execute=vi.fn();await expect(executeScenarioPlan(['push-enabled','push-enabled'],execute)).rejects.toThrow('scenario_plan_invalid');
    await expect(executeScenarioPlan(['unknown'] as never,execute)).rejects.toThrow('scenario_plan_invalid');expect(execute).not.toHaveBeenCalled();
  });
});
