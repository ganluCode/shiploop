import { expect, it } from 'vitest';
import { resolveBatchTargetBaseline } from '../../../packages/core/src/application/batch-target-baseline.ts';

const base = 'a'.repeat(40);
const run = (id: string, inputSnapshot: object, extra = {}) => ({id,projectId:'p',batchId:'b',featureId:'f',
  workKey:'work',inputSnapshot:{planDigest:'plan',...inputSnapshot},...extra});
it('uses original authorization through finalization retry lineage', () => {
  const original=run('original',{integrationAuthorization:{targetBaseline:base}});
  const retry=run('retry',{workspaceBaseline:{baseCommit:'c'.repeat(40)},finalization:{historicalRunId:'original'}});
  expect(resolveBatchTargetBaseline([retry,run('successor',{integrationAuthorization:{targetBaseline:base}})],()=>original)).toBe(base);
});
it.each(['batchId','projectId','featureId','workKey'])('rejects retry lineage identity drift: %s', field => {
  const retry=run('retry',{finalization:{historicalRunId:'original'}});
  expect(resolveBatchTargetBaseline([retry],()=>run('original',{workspaceBaseline:{baseCommit:base}},{[field]:'other'}))).toBeNull();
});
it('keeps conflicting, absent, and cyclic authorizations blocked', () => {
  const first=run('first',{workspaceBaseline:{baseCommit:base}});
  expect(resolveBatchTargetBaseline([first,run('other',{workspaceBaseline:{baseCommit:'b'.repeat(40)}})],()=>first)).toBeNull();
  expect(resolveBatchTargetBaseline([],()=>first)).toBeNull();
  const cyclic=run('cyclic',{finalization:{historicalRunId:'cyclic'}});
  expect(resolveBatchTargetBaseline([cyclic],()=>cyclic)).toBeNull();
});
