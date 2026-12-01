import { createHash } from 'node:crypto';
import { assertDagBarriers, assertDagBaseline, type DagBaseline } from './dag-concurrency.ts';
/** F-013 scenario requirements. Descriptions alone do not constitute Phase evidence. */
const features = [
  { id: 'A', runtime: 'codex_cli', dependsOn: [] },
  { id: 'B', runtime: 'claude_code', dependsOn: [] },
  { id: 'C', runtime: 'pi', dependsOn: ['A', 'B'] },
] as const;
const common = ['barriers', 'resources', 'queue', 'commits', 'git-operation', 'verification', 'notification'];
export const selectConcurrencyCases = () => [
  { id: 'serial', concurrency: 1, approvalRequired: false, features, status: 'not_run', facts: common },
  { id: 'overlap', concurrency: 2, approvalRequired: true, features, status: 'not_run', facts: common },
  { id: 'contention', concurrency: 2, approvalRequired: true, features, status: 'not_run', facts: [...common, 'leases', 'processes', 'worktrees'] },
  { id: 'conflict', concurrency: 2, approvalRequired: true, features, status: 'not_run', facts: [...common, 'conflict-worktree', 'repair-starts'] },
] as const;

export const CONCURRENCY_CHECKS = [
  {id:'serial-default',caseId:'serial',file:'test/modules/diagnostics/p09-2-resilience-concurrency-independent-tasks-phase.test.ts',pattern:'same Run serial Tasks',minimum:1,facts:['serial-task-order','dag-wait']},
  {id:'overlap-barriers',caseId:'overlap',file:'test/modules/execution/dispatch/p05-4-f008-feature-dispatch-vertical.test.ts',pattern:'case:real-feature-overlap-and-dependent-wait',minimum:1,facts:['barrier-overlap','successor-wait','leases']},
  {id:'single-dispatch-owner',caseId:'contention',file:'test/modules/execution/dispatch/p05-4-f008-feature-dispatch-vertical.test.ts',pattern:'case:duplicate-wake-host-rebuild',minimum:1,facts:['single-attempt','persistent-budget']},
  {id:'shared-git-contention',caseId:'contention',file:'test/modules/diagnostics/p09-2-resilience-concurrency-feature-runs-phase.test.ts',pattern:'case:concurrency-feature-runs',minimum:1,facts:['real-host','common-git-lock','queue','barrier-overlap']},
  {id:'fixed-inputs-to-successor',caseId:'overlap',file:'test/modules/delivery/p05-7-f008-integration-vertical.test.ts',pattern:'case:f008-real-fixed-integration-produces-successor-input',minimum:1,facts:['real-git-commits','C-worktree-baseline','A-B-files']},
  {id:'git-conflict-and-sha-drift',caseId:'conflict',file:'test/modules/delivery/p05-7-f008-integration-vertical.test.ts',pattern:'case:f008-real-block-(conflict|input-sha-drift)',minimum:2,facts:['conflict-worktree','input-sha-drift','operation-retained']},
] as const;
export interface ConcurrencyIdentity {sha:string;node:string;adapter:string;caseId:string;inputDigest:string;configDigest:string;runId:string}
export interface ConcurrencyEvidence {status:string;identity?:ConcurrencyIdentity;facts:readonly {kind:string;ref:string;sha256?:string}[]}
export const concurrencyDigest=(body:string|Uint8Array)=>createHash('sha256').update(body).digest('hex');
/** Full evidence requires independently saved, hashed facts; filenames alone never prove execution. */
export function validateConcurrencyEvidence(id:string,evidence:ConcurrencyEvidence,expected?:ConcurrencyIdentity,read?:(ref:string)=>Uint8Array,dag?:DagBaseline):void{
  const scenario=selectConcurrencyCases().find(c=>c.id===id);
  if(!scenario)throw Error('scenario_unknown');
  if(evidence.status!=='passed')throw Error('scenario_not_passed');
  if(new Set(evidence.facts.map(f=>f.kind)).size!==evidence.facts.length||new Set(evidence.facts.map(f=>f.ref)).size!==evidence.facts.length
    ||scenario.facts.some(kind=>!evidence.facts.some(f=>f.kind===kind&&f.ref.trim())))throw Error('scenario_fact_missing');
  if(!expected||!evidence.identity||!read||expected.caseId!==id||!/^[a-f0-9]{40}$/.test(expected.sha)||!/^v\d+\.\d+\.\d+$/.test(expected.node)
    ||!expected.adapter||!expected.runId||![expected.inputDigest,expected.configDigest].every(d=>/^[a-f0-9]{64}$/.test(d))
    ||Object.keys(expected).some(k=>evidence.identity![k as keyof ConcurrencyIdentity]!==expected[k as keyof ConcurrencyIdentity]))throw Error('scenario_identity_mismatch');
  // Read each fact once so semantic checks inspect the exact bytes whose hash was verified.
  const bodies = new Map<string, Uint8Array>();
  for(const fact of evidence.facts){
    const body = read(fact.ref);
    if(!fact.sha256||concurrencyDigest(body)!==fact.sha256)throw Error('scenario_fact_changed');
    bodies.set(fact.kind, body);
  }
  if (dag) {
    const parse = (kind: string, reason: string): unknown => {
      try { return JSON.parse(Buffer.from(bodies.get(kind)!).toString('utf8')); }
      catch { throw Error(reason); }
    };
    assertDagBarriers(id === 'serial' ? 'serial' : 'overlap', parse('barriers', 'dag_barrier_invalid'));
    assertDagBaseline(dag, parse('commits', 'dag_baseline_invalid'));
  }
}
