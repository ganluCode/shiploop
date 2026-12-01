/** Pure Phase assembly; importing this file allocates no SQLite/Host/process. */
import { createHash } from 'node:crypto';
export const FAILURE_GROUPS = ['failure-routing','verification-gates','git-notification'] as const;
export type FailureGroup = typeof FAILURE_GROUPS[number];
export const FAILURE_CASES = [
  {id:'routing-persistent-chain',group:'failure-routing',file:'test/modules/runtime/p04-3-failure-routing-integration.test.ts',
    pattern:'case:root-(switch|connection_interrupted|quota_blocked|authentication|protocol|unknown|unauthorized|stop-unconfirmed|all-fail)\\]',minimum:9,
    facts:['attempt-budget','stop-before-switch','bounded-chain','authority-rejection']},
  {id:'planning-rejection',group:'failure-routing',file:'test/modules/planning/p05-1-f006-planning-candidate-submit.test.ts',
    pattern:'case:(invalid-diagnostics|lease-and-timing)\\]',minimum:2,facts:['candidate-rejection','original-plan-preserved','receipt']},
  {id:'node-check-protocol',group:'verification-gates',file:'test/modules/verification/p03-7-f005-node-task-verification.test.ts',
    pattern:'accepts only a trusted non-empty report',minimum:1,facts:['empty-test-rejection','invalid-protocol-rejection']},
  {id:'feature-repair',group:'verification-gates',file:'test/modules/execution/feature-closeout-default.test.ts',
    pattern:'repairs the failed Feature check',minimum:3,facts:['authorized-repair','reverification','passed-tasks-not-replayed']},
  {id:'commit-receipt-recovery',group:'git-notification',file:'test/modules/verification/task-commit-recovery.test.ts',
    pattern:'lost-commit-receipt',minimum:1,facts:['git-commit','lost-receipt','no-new-runtime']},
  {id:'push-only-recovery',group:'git-notification',file:'test/modules/verification/task-push-recovery.test.ts',
    pattern:'legacy environment=false',minimum:1,facts:['bare-remote','push-rejection','local-work-preserved','publication-only-retry']},
  {id:'notification-reopen',group:'git-notification',file:'test/modules/notifications/p07-4-f008-notification-runtime.test.ts',
    pattern:'case:reopen-continuation\\]',minimum:1,facts:['outbox-watermark','delivery-receipt','no-duplicate-delivery']},
] as const;
export type FailureCase = typeof FAILURE_CASES[number];
export function selectFailureCases(group:FailureGroup):readonly FailureCase[]{
  if(!FAILURE_GROUPS.includes(group))throw Error('failure_group_unknown');
  return FAILURE_CASES.filter(s=>s.group===group);
}
export const digest = (bytes:string|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
export interface ReusedIdentity {sha:string;node:string;caseId:string;sourceDigest:string;planDigest:string}
/** A selected baseline assertion is evidence of that assertion, never fabricated resource snapshots. */
export function assertReusedReport(report:unknown,identity:ReusedIdentity,expected:ReusedIdentity,exitCode:number|null,minimum:number){
  if(!/^[a-f0-9]{40}$/.test(expected.sha)||!/^v\d+\.\d+\.\d+$/.test(expected.node)
    ||Object.keys(expected).some(k=>identity[k as keyof ReusedIdentity]!==expected[k as keyof ReusedIdentity])
    ||![expected.sourceDigest,expected.planDigest].every(d=>/^[a-f0-9]{64}$/.test(d)))throw Error('failure_evidence_identity');
  const r=report as {success?:boolean;testResults?:{assertionResults?:{status:string}[]}[]};
  const assertions=r?.testResults?.flatMap(s=>s.assertionResults??[])??[];
  const passed=assertions.filter(a=>a.status==='passed').length;
  if(exitCode!==0||r?.success!==true||passed<minimum||assertions.some(a=>a.status!=='passed'))throw Error('failure_evidence_incomplete');
}

/** Scope a real Vitest report to the trusted selector. Never count unrelated skipped tests. */
export function selectPhaseReportAssertions(value:unknown,pattern:string){
  const r=value as {success?:boolean;testResults?:{assertionResults?:{fullName?:string;status:string}[]}[]};
  if(!r||!Array.isArray(r.testResults))throw Error('failure_evidence_incomplete');
  const selected=new RegExp(pattern);
  return {...r,testResults:r.testResults.map(s=>({...s,assertionResults:(s.assertionResults??[]).filter(a=>typeof a.fullName==='string'&&selected.test(a.fullName))}))};
}
