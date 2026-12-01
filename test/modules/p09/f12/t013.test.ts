import {existsSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {selectConcurrencyCases,CONCURRENCY_CHECKS,validateConcurrencyEvidence,concurrencyDigest,type ConcurrencyIdentity} from '../../../helpers/harness-integration/concurrency-plan.ts';
import {assertReusedReport,selectPhaseReportAssertions,type ReusedIdentity} from '../../../helpers/harness-integration/failure-plan.ts';
const body=Buffer.from('independent resource observation');
const identity=(caseId:string):ConcurrencyIdentity=>({sha:'a'.repeat(40),node:'v22.19.0',adapter:'offline-test-1',caseId,inputDigest:'b'.repeat(64),configDigest:'c'.repeat(64),runId:'temporary-run'});
const facts=(id:string)=>selectConcurrencyCases().find(c=>c.id===id)!.facts.map(kind=>({kind,ref:kind+'.json',sha256:concurrencyDigest(body)}));
describe('P09-12 F013 concurrent scenario delivery (Task-local only)',()=>{
 it('delivers a selectable executable Phase entry and all real reuse windows',()=>{
  expect(existsSync('test/phase/p09/harness-concurrency-integration.test.ts')).toBe(true);
  for(const check of CONCURRENCY_CHECKS){expect(existsSync(check.file),check.file).toBe(true);expect(check.minimum).toBeGreaterThan(0);expect(()=>new RegExp(check.pattern)).not.toThrow();}
  expect(new Set(CONCURRENCY_CHECKS.map(c=>c.caseId))).toEqual(new Set(['serial','overlap','contention','conflict']));
 });
 it('retains explicit mixed route/DAG requirements and approved capacity boundaries',()=>{
  const cases=selectConcurrencyCases();expect(cases.map(c=>c.id)).toEqual(['serial','overlap','contention','conflict']);
  for(const c of cases){expect(c.features).toEqual([{id:'A',runtime:'codex_cli',dependsOn:[]},{id:'B',runtime:'claude_code',dependsOn:[]},{id:'C',runtime:'pi',dependsOn:['A','B']}]);expect(c.status).toBe('not_run');}
  expect(cases[0].concurrency).toBe(1);expect(cases[1].concurrency).toBe(2);expect(cases[1].approvalRequired).toBe(true);
 });
 it.each(['serial','overlap','contention','conflict'])('checks independently hashed real evidence identity for %s',id=>{
  const i=identity(id),e={status:'passed',identity:i,facts:facts(id)};
  expect(()=>validateConcurrencyEvidence(id,e,i,()=>body)).not.toThrow();
  expect(()=>validateConcurrencyEvidence(id,{...e,status:'not_run'},i,()=>body)).toThrow('scenario_not_passed');
  expect(()=>validateConcurrencyEvidence(id,{...e,facts:[]},i,()=>body)).toThrow('scenario_fact_missing');
  expect(()=>validateConcurrencyEvidence(id,e,i,()=>Buffer.from('changed'))).toThrow('scenario_fact_changed');
  expect(()=>validateConcurrencyEvidence(id,e,{...i,runId:'foreign'},()=>body)).toThrow('scenario_identity_mismatch');
 });
 it('rejects bare filenames, missing identities, unknown scenarios and duplicate kinds/references',()=>{
  const i=identity('serial'),e={status:'passed',identity:i,facts:facts('serial')};
  expect(()=>validateConcurrencyEvidence('serial',e)).toThrow('scenario_identity_mismatch');
  expect(()=>validateConcurrencyEvidence('foreign',e,i,()=>body)).toThrow('scenario_unknown');
  expect(()=>validateConcurrencyEvidence('serial',{...e,facts:[...e.facts,e.facts[0]!]},i,()=>body)).toThrow('scenario_fact_missing');
  expect(()=>validateConcurrencyEvidence('serial',{...e,facts:e.facts.map(f=>({...f,ref:'one-log'}))},i,()=>body)).toThrow('scenario_fact_missing');
  expect(()=>validateConcurrencyEvidence('serial',{...e,facts:e.facts.map(f=>({kind:f.kind,ref:f.ref}))},i,()=>body)).toThrow('scenario_fact_changed');
 });
 it('rejects stale SHA/Node/adapter/config/input even if passed was claimed',()=>{
  const i=identity('serial'),e={status:'passed',identity:i,facts:facts('serial')};
  for(const key of ['sha','node','adapter','inputDigest','configDigest'] as const){expect(()=>validateConcurrencyEvidence('serial',e,{...i,[key]:'changed'},()=>body)).toThrow('scenario_identity_mismatch');}
 });
 it('loads the reused process driver without allocating resources',async()=>{
  expect(typeof(await import('../../../helpers/harness-integration/failure-phase.ts')).runFailureCase).toBe('function');
 });
});

it('counts only selected Phase assertions while preserving skipped selected failures',()=>{
 const i:ReusedIdentity={sha:'a'.repeat(40),node:'v22.19.0',caseId:'selected',sourceDigest:'b'.repeat(64),planDigest:'c'.repeat(64)};
 const report={success:true,testResults:[{assertionResults:[{fullName:'selected check',status:'passed'},{fullName:'unrelated check',status:'skipped'}]}]};
 expect(()=>assertReusedReport(selectPhaseReportAssertions(report,'^selected'),i,i,0,1)).not.toThrow();
 const skipped={success:true,testResults:[{assertionResults:[{fullName:'selected check',status:'skipped'}]}]};
 expect(()=>assertReusedReport(selectPhaseReportAssertions(skipped,'^selected'),i,i,0,1)).toThrow('failure_evidence_incomplete');
 expect(()=>assertReusedReport(selectPhaseReportAssertions(report,'not-selected'),i,i,0,1)).toThrow('failure_evidence_incomplete');
 expect(()=>selectPhaseReportAssertions(null,'selected')).toThrow('failure_evidence_incomplete');
});
