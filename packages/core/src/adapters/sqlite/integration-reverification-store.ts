import { isDeepStrictEqual } from 'node:util';
import type { SqliteStorageSession } from './session.js';
import type { IntegrationVerificationExecutionResult } from '../../ports/integration-verification.js';
import { StorageError } from '../../ports/errors.js';
import { validatePositiveInteger, validateSha256Digest, validateStableId } from '../../ports/validation.js';

export interface IntegrationReverificationInput {
  readonly projectId: string; readonly attemptId: string; readonly operationId: string; readonly runId: string;
  readonly head: string; readonly tree: string; readonly inputDigest: string; readonly policyDigest: string;
  readonly sourcePlanRevision: number; readonly ownerId: string; readonly ownerVersion: number; readonly startedAt: number;
}
export type IntegrationReverificationAttempt = IntegrationReverificationInput & { readonly result: IntegrationVerificationExecutionResult | null };

export function createSqliteIntegrationReverificationStore(session: SqliteStorageSession) {
  const db = session.database;
  const operation = 'IntegrationReverification';
  function fail(reason: string): never { throw new StorageError('conflict', operation, reason, { details: { reason } }); }
  function requireTransaction() { if (!db.inTransaction) throw new TypeError(`${operation} requires a transaction`); }
  function read(projectId: string, attemptId: string): IntegrationReverificationAttempt | null {
    const row = db.prepare('SELECT * FROM integration_reverification_attempts WHERE project_id=? AND attempt_id=?').get(projectId, attemptId) as Record<string, any> | undefined;
    if (!row) return null;
    return { projectId: row.project_id, attemptId: row.attempt_id, operationId: row.operation_id, runId: row.run_id,
      head: row.head, tree: row.tree, inputDigest: row.input_digest, policyDigest: row.policy_digest,
      sourcePlanRevision: row.source_plan_revision, ownerId: row.owner_id, ownerVersion: row.owner_version,
      startedAt: row.started_at, result: row.result === null ? null : JSON.parse(row.result) };
  }
  function createInTransaction(input: IntegrationReverificationInput): IntegrationReverificationAttempt {
    requireTransaction();
    for (const key of ['projectId', 'attemptId', 'operationId', 'runId', 'ownerId'] as const) validateStableId(input[key], { operation }, key);
    for (const key of ['inputDigest', 'policyDigest'] as const) validateSha256Digest(input[key], { operation }, key);
    for (const key of ['sourcePlanRevision', 'ownerVersion', 'startedAt'] as const) validatePositiveInteger(input[key], { operation }, key);
    if (![input.head, input.tree].every(value => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value))) fail('invalid_identity');
    const prior = read(input.projectId, input.attemptId);
    if (prior) {
      const { result: _result, ...identity } = prior;
      if (!isDeepStrictEqual(identity, input)) fail('attempt_identity_conflict');
      return prior;
    }
    const source = db.prepare(`SELECT c.run_id,c.owner_id,c.owner_version,c.verification_started,c.verification_result,c.reason,g.status FROM integration_execution_claims c
      JOIN git_operations g ON g.project_id=c.project_id AND g.id=c.operation_id
      WHERE c.project_id=? AND c.operation_id=?`).get(input.projectId, input.operationId) as { run_id: string; owner_id: string; owner_version: number; status: string;
        verification_started: number; verification_result: string | null; reason: string | null } | undefined;
    const preparationFailure = source?.status === 'pending' && source.verification_started === 1
      && source.verification_result === null
      && (source.reason === null
        || ['integration_dependencies_missing', 'integration_dependencies_incomplete', 'verification_retry_authorized'].includes(source.reason));
    if (!source || (source.status !== 'failed' && !preparationFailure) || source.run_id !== input.runId || source.owner_id !== input.ownerId || source.owner_version !== input.ownerVersion) fail('source_not_failed_or_identity_changed');
    if (db.prepare('SELECT 1 FROM integration_reverification_attempts WHERE project_id=? AND operation_id=? AND result IS NULL').get(input.projectId, input.operationId)) fail('attempt_active');
    db.prepare(`INSERT INTO integration_reverification_attempts(project_id,attempt_id,operation_id,run_id,head,tree,input_digest,policy_digest,source_plan_revision,owner_id,owner_version,started_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.projectId,input.attemptId,input.operationId,input.runId,input.head,input.tree,input.inputDigest,input.policyDigest,input.sourcePlanRevision,input.ownerId,input.ownerVersion,input.startedAt);
    return read(input.projectId, input.attemptId)!;
  }
  function settleInTransaction(projectId: string, attemptId: string, result: IntegrationVerificationExecutionResult): IntegrationReverificationAttempt {
    requireTransaction();
    const prior = read(projectId, attemptId);
    if (!prior) fail('attempt_not_found');
    if (!result || typeof result !== 'object' || Array.isArray(result)) fail('invalid_result');
    if (result.stopped !== true) fail('verification_stop_unconfirmed');
    if (result.commitSha !== prior.head || result.treeSha !== prior.tree || result.inputDigest !== prior.inputDigest) fail('result_identity_conflict');
    if (prior.result !== null) {
      if (!isDeepStrictEqual(prior.result, result)) fail('result_conflict');
      return prior;
    }
    const serialized = JSON.stringify(result);
    if (!serialized || JSON.parse(serialized) === null) fail('invalid_result');
    db.prepare('UPDATE integration_reverification_attempts SET result=? WHERE project_id=? AND attempt_id=? AND result IS NULL').run(serialized, projectId, attemptId);
    return read(projectId, attemptId)!;
  }
  return { read, createInTransaction, settleInTransaction };
}
