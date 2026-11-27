import {expect,it} from 'vitest';
import {validateBatchRepairAuthorizationPayload} from '../../../packages/core/src/ports/batch-repair-authorization.ts';
import {parseAppCliArgs} from '../../../packages/cli/src/app/args.ts';

const payload={phaseId:'phase',batchId:'batch',candidateId:'candidate',expectedCandidateRevision:2,
  writablePaths:['src/file.ts'],budget:{remainingAttempts:1,remainingTokens:1000,remainingRuntimeMs:1000,deadlineUtcMs:2000}};
it('requires an exact relative file grant and at most three attempts',()=>{
  expect(validateBatchRepairAuthorizationPayload(payload)).toEqual(payload);
  for(const path of ['../secret','/tmp/secret','.git/config','a/../../secret','foo/.shiploop/run','db.sqlite','a\\b']) {
    expect(()=>validateBatchRepairAuthorizationPayload({...payload,writablePaths:[path]}),path).toThrow();
  }
  expect(()=>validateBatchRepairAuthorizationPayload({...payload,budget:{...payload.budget,remainingAttempts:4}})).toThrow();
});
it('requires explicit confirmation and CAS before accepting the CLI repair grant',()=>{
  const batch='c662c7d8-bae0-4a38-b854-1be67182ad3d';
  const args=['execution','repair-authorize',batch,'--project','acd37b04-391d-45e6-8f74-c6c472087bbb','--revision','4','--input','grant.json'];
  expect(()=>parseAppCliArgs(args)).toThrow();
  expect(parseAppCliArgs([...args,'--confirm','--json'])).toMatchObject({commandId:'execution.repair-authorize',
    batchId:batch,revision:4,inputFile:'grant.json',confirm:true});
});
it('accepts only a single-attempt extension tied to a previous authorization',()=>{
  const extendAfterAuthorizationId='a'.repeat(64);
  expect(validateBatchRepairAuthorizationPayload({...payload,extendAfterAuthorizationId}))
    .toEqual({...payload,extendAfterAuthorizationId});
  expect(()=>validateBatchRepairAuthorizationPayload({...payload,extendAfterAuthorizationId:'wrong'})).toThrow();
  expect(()=>validateBatchRepairAuthorizationPayload({...payload,extendAfterAuthorizationId,
    budget:{...payload.budget,remainingAttempts:2}})).toThrow();
});
it('requires explicit confirmation before executing an authorized repair during finalize',()=>{
  const batch='c662c7d8-bae0-4a38-b854-1be67182ad3d';
  const args=['execution','finalize',batch,'--project','acd37b04-391d-45e6-8f74-c6c472087bbb','--phase','phase-1',
    '--revision','4','--repair-authorization','a'.repeat(64)];
  expect(()=>parseAppCliArgs(args)).toThrow();
  expect(parseAppCliArgs([...args,'--confirm'])).toMatchObject({commandId:'execution.finalize',repairAuthorizationId:'a'.repeat(64)});
});
