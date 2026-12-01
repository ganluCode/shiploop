import {existsSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {FAILURE_GROUPS,FAILURE_CASES,selectFailureCases,digest,assertReusedReport,type ReusedIdentity} from '../../../helpers/harness-integration/failure-plan.ts';
const identity:ReusedIdentity={sha:'a'.repeat(40),node:'v22.19.0',caseId:'node-check-protocol',sourceDigest:digest('source'),planDigest:digest('plan')};
const report=()=>({success:true,testResults:[{assertionResults:[{status:'passed'}]}]});
describe('P09-12 F-014 Phase assembly, no resource execution',()=>{
 it.each(FAILURE_GROUPS)('delivers independently selectable %s with actual injection sources',group=>{
  expect(existsSync(`test/phase/p09/harness-${group}.test.ts`)).toBe(true);
  expect(selectFailureCases(group).length).toBeGreaterThan(0);
  for(const scene of selectFailureCases(group)){expect(existsSync(scene.file),scene.file).toBe(true);expect(scene.minimum).toBeGreaterThan(0);expect(scene.facts.length).toBeGreaterThan(1);expect(()=>new RegExp(scene.pattern)).not.toThrow();}
 });
 it('covers routing, candidate rejection, verification, repair, Git recovery and outbox replay without duplicating state machines',()=>{
  expect(new Set(FAILURE_CASES.map(s=>s.id)).size).toBe(FAILURE_CASES.length);
  expect(FAILURE_CASES.map(s=>s.id)).toEqual(expect.arrayContaining(['routing-persistent-chain','planning-rejection','node-check-protocol','feature-repair','commit-receipt-recovery','push-only-recovery','notification-reopen']));
  expect(()=>selectFailureCases('foreign' as never)).toThrow('failure_group_unknown');
 });
 it('selects the intended frozen fault windows',()=>{
  const routing=new RegExp(FAILURE_CASES[0].pattern);
  expect(routing.test('[case:root-switch] persists failure')).toBe(true);
  expect(routing.test('[case:root-authentication] refuses')).toBe(true);
  expect(routing.test('[case:root-stale-fence] other')).toBe(false);
  expect(new RegExp(FAILURE_CASES[1].pattern).test('[case:invalid-diagnostics] bad candidate')).toBe(true);
  expect(new RegExp(FAILURE_CASES[6].pattern).test('[case:reopen-continuation] replay')).toBe(true);
 });
 it('accepts actual successful selected assertions only',()=>{expect(()=>assertReusedReport(report(),identity,identity,0,1)).not.toThrow();});
 it.each([null,{}, {success:false}, {success:true,testResults:[]}, {success:true,testResults:[{assertionResults:[{status:'skipped'}]}]}, {success:true,testResults:[{assertionResults:[{status:'failed'}]}]}])('rejects failed/not_run/empty evidence: %j',r=>{
  expect(()=>assertReusedReport(r,identity,identity,0,1)).toThrow('failure_evidence_incomplete');
 });
 it('rejects mixed passed and unexecuted or unknown assertions',()=>{
  for(const status of ['skipped','pending','unknown']) {
   expect(()=>assertReusedReport({success:true,testResults:[{assertionResults:[{status:'passed'},{status}]}]},identity,identity,0,1)).toThrow('failure_evidence_incomplete');
  }
 });
 it('rejects nonzero exit and identity/source/config drift even if a report claims success',()=>{
  expect(()=>assertReusedReport(report(),identity,identity,1,1)).toThrow();
  for(const key of Object.keys(identity)){expect(()=>assertReusedReport(report(),{...identity,[key]:'changed'},identity,0,1)).toThrow('failure_evidence_identity');}
 });
 it('loads the reusable driver without launching a Phase subprocess',async()=>{
  expect(typeof(await import('../../../helpers/harness-integration/failure-phase.ts')).runFailureCase).toBe('function');
 });
});
