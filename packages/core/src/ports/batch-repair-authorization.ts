import { StorageError } from './errors.js';
import { requirePlainObject, rejectUnknownKeys, validateStableId, validatePositiveInteger, validateSha256Digest } from './validation.js';
import { validateRuntimeStrategy, type RuntimeStrategyV1 } from './settings-schema.js';

export const BATCH_REPAIR_AUTHORIZE = 'execution.batch.repair.authorize' as const;

export interface BatchRepairAuthorizationPayload {
  readonly phaseId: string;
  readonly batchId: string;
  readonly candidateId: string;
  readonly expectedCandidateRevision: number;
  readonly writablePaths: readonly string[];
  readonly budget: { readonly remainingAttempts: number; readonly remainingTokens: number;
    readonly remainingRuntimeMs: number; readonly deadlineUtcMs: number };
  readonly strategy?: RuntimeStrategyV1;
  readonly extendAfterAuthorizationId?: string;
}

export interface BatchRepairAuthorizationResult {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly batchId: string;
  readonly candidateId: string;
  readonly candidateRevision: number;
  readonly authorizationId: string;
  readonly authorizationDigest: string;
  readonly status: 'authorized';
  readonly runtimeExecuted: false;
}

export function validateBatchRepairAuthorizationPayload(value: unknown): BatchRepairAuthorizationPayload {
  const ctx = { operation: BATCH_REPAIR_AUTHORIZE };
  const raw = requirePlainObject(value, ctx, 'payload');
  rejectUnknownKeys(raw, ['phaseId','batchId','candidateId','expectedCandidateRevision','writablePaths','budget','strategy','extendAfterAuthorizationId'],ctx,'payload');
  const budget = requirePlainObject(raw.budget,ctx,'budget');
  rejectUnknownKeys(budget,['remainingAttempts','remainingTokens','remainingRuntimeMs','deadlineUtcMs'],ctx,'budget');
  const invalid = (): never => { throw new StorageError('validation',ctx.operation,'Invalid Batch repair grant',{details:{reason:'repair_scope_invalid'}}); };
  if (!Array.isArray(raw.writablePaths) || !raw.writablePaths.length || raw.writablePaths.length>512) invalid();
  const paths = (raw.writablePaths as unknown[]).map(path=>{
    if(typeof path!=='string' || !path || path.length>512 || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path)
      || path.split('/').some(part=>!part || part==='.' || part==='..' || part.toLowerCase()==='.git' || part.toLowerCase()==='.shiploop')
      || /\.(?:db|sqlite|sqlite3)$/i.test(path)) return invalid();
    return path;
  }).sort();
  if(new Set(paths).size!==paths.length)invalid();
  const remainingAttempts=validatePositiveInteger(budget.remainingAttempts,ctx,'remainingAttempts');
  const extension = raw.extendAfterAuthorizationId === undefined ? undefined
    : validateSha256Digest(raw.extendAfterAuthorizationId,ctx,'extendAfterAuthorizationId');
  if(remainingAttempts>3 || (extension !== undefined && remainingAttempts !== 1))invalid();
  return {phaseId:validateStableId(raw.phaseId,ctx,'phaseId'),batchId:validateStableId(raw.batchId,ctx,'batchId'),
    candidateId:validateStableId(raw.candidateId,ctx,'candidateId'),
    expectedCandidateRevision:validatePositiveInteger(raw.expectedCandidateRevision,ctx,'expectedCandidateRevision'),
    writablePaths:paths,budget:{remainingAttempts,remainingTokens:validatePositiveInteger(budget.remainingTokens,ctx,'remainingTokens'),
      remainingRuntimeMs:validatePositiveInteger(budget.remainingRuntimeMs,ctx,'remainingRuntimeMs'),
      deadlineUtcMs:validatePositiveInteger(budget.deadlineUtcMs,ctx,'deadlineUtcMs')},
    ...(raw.strategy===undefined?{}:{strategy:validateRuntimeStrategy(raw.strategy,ctx,'strategy')}),
    ...(extension===undefined?{}:{extendAfterAuthorizationId:extension})};
}

export function validateBatchRepairAuthorizationResult(value: unknown): BatchRepairAuthorizationResult {
  const ctx={operation:BATCH_REPAIR_AUTHORIZE};
  const raw=requirePlainObject(value,ctx,'result');
  rejectUnknownKeys(raw,['schemaVersion','projectId','batchId','candidateId','candidateRevision','authorizationId','authorizationDigest','status','runtimeExecuted'],ctx,'result');
  if(raw.schemaVersion!==1 || raw.status!=='authorized' || raw.runtimeExecuted!==false)throw new StorageError('validation',ctx.operation,'Invalid repair authorization result');
  for(const key of ['projectId','batchId','candidateId','authorizationId'])validateStableId(raw[key],ctx,key);
  validatePositiveInteger(raw.candidateRevision,ctx,'candidateRevision');
  validateSha256Digest(raw.authorizationDigest,ctx,'authorizationDigest');
  return raw as unknown as BatchRepairAuthorizationResult;
}
