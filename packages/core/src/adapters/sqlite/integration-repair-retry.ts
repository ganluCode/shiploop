import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { StorageError } from '../../ports/errors.js';
import { validateGitAgentRepairRequest, validateGitAgentRepairRuntimeOutput, type GitAgentRepairRequest } from '../../ports/git-agent-repair.js';
import { validateTaskClaimDispatch } from '../../ports/task-claim.js';
import { validateWorkProcessIdentity } from '../../ports/work-resources.js';
import { createSqliteExecutionSlotAccess } from './execution-slots.js';
import type { SqliteStorageSession } from './session.js';
import { validateIntegrationObservation } from '../../ports/git-integration-observation.js';
import { validateGitOperationRegisterInput } from '../../ports/git-operations.js';
import { stableStringify } from '../../ports/feature-plan.js';

const fail = (reason: string): never => { throw new StorageError('conflict', 'IntegrationRepairRetry',
  'Integration repair retry rejected', { details: { reason } }); };

/** A later frozen merge conflict is a new step, not a retry of a retained candidate. */
export function completedIntegrationRepairStep(session: SqliteStorageSession, request: GitAgentRepairRequest): boolean {
  const db=session.database;
  const old=db.prepare('SELECT observation FROM git_integration_observations WHERE project_id=? AND operation_id=? AND id=?')
    .get(request.projectId,request.source.operationId,request.source.evidenceId) as {observation:string}|undefined;
  const latest=db.prepare('SELECT observation FROM git_integration_observations WHERE project_id=? AND operation_id=? ORDER BY sequence DESC LIMIT 1')
    .get(request.projectId,request.source.operationId) as {observation:string}|undefined;
  const claim=db.prepare('SELECT intent FROM integration_execution_claims WHERE project_id=? AND operation_id=?')
    .get(request.projectId,request.source.operationId) as {intent:string}|undefined;
  if (!old || !latest || !claim) return false;
  try {
    const intent=validateGitOperationRegisterInput(JSON.parse(claim.intent));
    const before=validateIntegrationObservation(JSON.parse(old.observation),intent);
    const after=validateIntegrationObservation(JSON.parse(latest.observation),intent);
    if (createHash('sha256').update(stableStringify(before)).digest('hex') !== request.source.evidenceDigest
      || before.reason !== 'merge_conflict' || !before.workspace || after.steps.length <= before.steps.length
      || !isDeepStrictEqual(before.steps,after.steps.slice(0,before.steps.length))) return false;
    const step=after.steps[before.steps.length]!;
    return step.status === 'succeeded' && step.parentBefore === before.workspace.currentHead;
  } catch { return false; }
}

/** Validate retained failures first; release only their exact dispatch inside the admitting transaction. */
export function prepareIntegrationRepairRetry(session: SqliteStorageSession, request: GitAgentRepairRequest, now: () => number) {
  const db = session.database;
  if (!db.inTransaction) throw new TypeError('Integration repair retry requires a transaction');
  const rows = db.prepare(`SELECT a.request,a.run_id,t.attempt_id,t.output,t.stopped_at,t.process_identity,t.dispatch,t.owner_id,t.host_instance_id
    FROM integration_repair_authorizations a LEFT JOIN integration_repair_attempts t
      ON t.project_id=a.project_id AND t.repair_id=a.repair_id
    WHERE a.project_id=? AND a.operation_id=? ORDER BY a.created_at,a.repair_id`)
    .all(request.projectId, request.source.operationId) as { request: string; run_id: string; attempt_id: string | null;
      output: string | null; stopped_at: number | null; process_identity: string | null; dispatch: string | null;
      owner_id: string; host_instance_id: string }[];
  const releases: (() => void)[] = [];
  for (const row of rows) {
    if (row.run_id !== request.runId || !row.attempt_id || row.stopped_at === null || !row.process_identity || !row.output || !row.dispatch) fail('repair_stop_unconfirmed');
    validateWorkProcessIdentity(JSON.parse(row.process_identity!));
    const previous = validateGitAgentRepairRequest(JSON.parse(row.request), { nowUtcMs: 0 });
    const output = validateGitAgentRepairRuntimeOutput(JSON.parse(row.output!), previous);
    const completed=output.failureCode === null && ['modified','no_change'].includes(output.status)
      && completedIntegrationRepairStep(session,previous);
    const unsuccessful = output.status === 'failed' && output.failureCode !== null
      || output.status === 'no_change' && previous.source.failureKind === 'conflict' && output.failureCode === null;
    if (!completed && (!unsuccessful
      || db.prepare('SELECT 1 FROM integration_repair_candidate_holds WHERE project_id=? AND repair_id=?')
        .get(request.projectId, previous.repairId))) fail('repair_retry_not_safe');
    if (!isDeepStrictEqual(previous.target, request.target)
      || previous.source.operationId !== request.source.operationId || previous.source.operationDigest !== request.source.operationDigest
      || previous.source.inputDigest !== request.source.inputDigest
      || !completed && (!isDeepStrictEqual(previous.source, request.source)
      || !isDeepStrictEqual(previous.workspace, request.workspace) || !isDeepStrictEqual(previous.writablePaths, request.writablePaths)
      || !isDeepStrictEqual(previous.conflictFiles, request.conflictFiles))) fail('repair_retry_scope_changed');
    const dispatch = validateTaskClaimDispatch(JSON.parse(row.dispatch!));
    const claim = db.prepare('SELECT state FROM run_dispatch_claims WHERE project_id=? AND id=? AND run_id=? AND claim_version=? AND owner_id=? AND host_instance_id=?')
      .get(request.projectId, dispatch.claimId, request.runId, dispatch.claimVersion, row.owner_id, row.host_instance_id) as { state: string } | undefined;
    if (!claim) return fail('repair_dispatch_unverified');
    if (!['held', 'released'].includes(claim.state)) fail('repair_dispatch_unverified');
    releases.push(() => {
      createSqliteExecutionSlotAccess(session, { nowUtcMs: now }).releaseInTransaction({ projectId: request.projectId,
        ...dispatch, ownerId: row.owner_id, hostInstanceId: row.host_instance_id });
      if (claim.state === 'held') {
        const changed = db.prepare(`UPDATE run_dispatch_claims SET state='released',settled_at=?,updated_at=?,revision=revision+1
          WHERE project_id=? AND id=? AND state='held' AND claim_version=? AND owner_id=? AND host_instance_id=?`)
          .run(now(), now(), request.projectId, dispatch.claimId, dispatch.claimVersion, row.owner_id, row.host_instance_id);
        if (changed.changes !== 1) fail('repair_dispatch_unverified');
      }
    });
  }
  const active = db.prepare("SELECT id FROM run_dispatch_claims WHERE project_id=? AND run_id=? AND state<>'released'")
    .all(request.projectId, request.runId) as { id: string }[];
  const ownedClaims = new Set(rows.filter(row => row.dispatch).map(row => validateTaskClaimDispatch(JSON.parse(row.dispatch!)).claimId));
  if (active.some(row => !ownedClaims.has(row.id))) fail('coding_or_dispatch_already_started');
  return () => { for (const release of releases) release(); };
}
