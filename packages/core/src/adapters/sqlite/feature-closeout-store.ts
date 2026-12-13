import type { FeatureCloseoutKey, FeatureCloseoutRecord, FeatureCloseoutStage, FeatureCloseoutStore } from '../../ports/feature-closeout.js';
import { StorageError } from '../../ports/errors.js';
import { validateStableId } from '../../ports/validation.js';
import type { SqliteStorageSession } from './session.js';

const operation = 'FeatureCloseout';
/** Called only by the authorized resume transaction after occupancy/CAS checks. */
export function resumeBlockedFeatureCloseout(session: SqliteStorageSession, projectId: string, runId: string): void {
  if (!session.database.inTransaction) throw new TypeError('closeout_resume_requires_transaction');
  const repairCloseout = session.database.prepare(`SELECT input_digest,repair_count,max_repairs FROM feature_closeouts
    WHERE project_id=? AND run_id=? AND stage='reconcile_required'
      AND reason IN ('repair_outcome_unknown','repair_stop_unconfirmed')`).get(projectId, runId) as
    { input_digest: string; repair_count: number; max_repairs: number } | undefined;
  const failedCloseout = session.database.prepare(`SELECT input_digest,repair_count,max_repairs FROM feature_closeouts
    WHERE project_id=? AND run_id=? AND stage='failed' AND reason='repair_failed'`).get(projectId, runId) as
    { input_digest: string; repair_count: number; max_repairs: number } | undefined;
  const closeout = repairCloseout ?? failedCloseout;
  if (closeout) {
    const repairs = session.database.prepare(`SELECT ordinal,input_digest,status,stop_confirmed FROM feature_repair_attempts
      WHERE project_id=? AND run_id=? ORDER BY ordinal LIMIT 4`).all(projectId, runId) as
      { ordinal: number; input_digest: string; status: string; stop_confirmed: number }[];
    if (repairs.length !== closeout.repair_count || repairs.length < 1 || repairs.length > closeout.max_repairs
      || repairs.some((repair, index) => repair.ordinal !== index + 1 || repair.input_digest !== closeout.input_digest
        || repair.stop_confirmed !== 1 || !['completed', 'failed', 'interrupted'].includes(repair.status))) {
      reject('repair_reconciliation_required');
    }
    // Resume authorizes a fresh verification, never accepts the previous
    // candidate as passed or resets the durable repair allowance/history.
    session.database.prepare(`UPDATE feature_closeouts SET stage='pending',reason=NULL,revision=revision+1
      WHERE project_id=? AND run_id=? AND stage='reconcile_required'
        AND reason IN ('repair_outcome_unknown','repair_stop_unconfirmed')`).run(projectId, runId);
    session.database.prepare(`UPDATE feature_closeouts SET stage='pending',reason=NULL,revision=revision+1
      WHERE project_id=? AND run_id=? AND stage='failed' AND reason='repair_failed'`).run(projectId, runId);
  }
  session.database.prepare(`UPDATE feature_closeouts SET stage='verified',reason=NULL,revision=revision+1
    WHERE project_id=? AND run_id=? AND stage='blocked' AND evidence_ref IS NOT NULL
      AND reason IN ('auto_push_retry_required','feature_commit_retry_required')`).run(projectId,runId);
  session.database.prepare(`UPDATE feature_closeouts SET stage='pending',reason=NULL,revision=revision+1
    WHERE project_id=? AND run_id=? AND stage='blocked' AND evidence_ref IS NULL
      AND reason IN ('feature_stop_unconfirmed','feature_workspace_unavailable','feature_tasks_not_passed',
        'feature_check_plan_unavailable','feature_check_scope_missing','feature_check_policy_invalid','run_control_blocked')`)
    .run(projectId,runId);
}
const allowed: Record<FeatureCloseoutStage, readonly FeatureCloseoutStage[]> = {
  pending: ['verifying', 'blocked', 'failed'],
  verifying: ['verified', 'repairing', 'failed', 'blocked', 'reconcile_required'],
  verified: ['committing', 'blocked', 'failed'],
  repairing: ['pending', 'failed', 'blocked', 'reconcile_required'],
  committing: ['completed', 'blocked', 'failed', 'reconcile_required'],
  completed: [], failed: [], blocked: [], reconcile_required: [],
};
function reject(reason: string): never {
  throw new StorageError('conflict', operation, 'Feature closeout transition rejected', { details: { reason } });
}
function decode(row: Record<string, unknown>): FeatureCloseoutRecord {
  return { projectId: row.project_id as string, runId: row.run_id as string, featureId: row.feature_id as string,
    inputDigest: row.input_digest as string, stage: row.stage as FeatureCloseoutStage, revision: row.revision as number,
    repairCount: row.repair_count as number, maxRepairs: row.max_repairs as number, owner: row.owner as string,
    evidenceRef: row.evidence_ref as string | null, reason: row.reason as string | null };
}
export function createSqliteFeatureCloseoutStore(session: SqliteStorageSession): FeatureCloseoutStore {
  const read = (projectId: string, runId: string) => {
    validateStableId(projectId, { operation }, 'projectId'); validateStableId(runId, { operation }, 'runId');
    const row = session.database.prepare('SELECT * FROM feature_closeouts WHERE project_id = ? AND run_id = ?').get(projectId, runId);
    return row ? decode(row as Record<string, unknown>) : null;
  };
  return {
    read,
    admit(key: FeatureCloseoutKey, owner: string, maxRepairs: number) {
      for (const field of ['projectId', 'runId', 'featureId'] as const) validateStableId(key[field], { operation }, field);
      validateStableId(owner, { operation }, 'owner');
      if (!/^[a-f0-9]{64}$/.test(key.inputDigest) || !Number.isInteger(maxRepairs) || maxRepairs < 0 || maxRepairs > 3) reject('invalid_closeout_input');
      return session.transactWrite(operation + '.admit', () => {
        const previous = read(key.projectId, key.runId);
        if (previous) {
          if (previous.featureId !== key.featureId || previous.inputDigest !== key.inputDigest || previous.maxRepairs !== maxRepairs) reject('closeout_identity_changed');
          return previous;
        }
        session.database.prepare(`INSERT INTO feature_closeouts
          (project_id,run_id,feature_id,input_digest,stage,revision,repair_count,max_repairs,owner)
          VALUES (?,?,?,?,'pending',1,0,?,?)`).run(key.projectId, key.runId, key.featureId, key.inputDigest, maxRepairs, owner);
        return read(key.projectId, key.runId)!;
      });
    },
    transition(current, change) {
      if (!allowed[current.stage]?.includes(change.stage)) reject('invalid_closeout_transition');
      if (change.stage === 'repairing' && current.repairCount >= current.maxRepairs) reject('repair_exhausted');
      if (change.reason != null && !/^[a-z][a-z0-9_.-]{0,127}$/.test(change.reason)) reject('invalid_reason');
      if (change.evidenceRef != null) validateStableId(change.evidenceRef, { operation }, 'evidenceRef');
      return session.transactWrite(operation + '.transition', () => {
        const result = session.database.prepare(`UPDATE feature_closeouts SET stage=?,revision=revision+1,
          repair_count=repair_count+?,evidence_ref=?,reason=?
          WHERE project_id=? AND run_id=? AND feature_id=? AND input_digest=? AND owner=? AND revision=? AND stage=?`).run(
          change.stage, change.stage === 'repairing' ? 1 : 0,
          change.evidenceRef === undefined ? current.evidenceRef : change.evidenceRef, change.reason ?? null,
          current.projectId, current.runId, current.featureId, current.inputDigest, current.owner, current.revision, current.stage);
        if (result.changes !== 1) reject('stale_closeout_receipt');
        return read(current.projectId, current.runId)!;
      });
    },
  };
}
