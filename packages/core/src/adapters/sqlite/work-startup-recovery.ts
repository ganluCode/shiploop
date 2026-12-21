import { readCurrentWorkspaceWriter, isUnstartedClaimBeforeWorkspacePreparation } from './workspace-writer.js';
import { readPendingTaskPush } from './pending-task-push.js';
import { readPendingTaskCommit } from './pending-task-commit.js';
import { readPendingTaskVerification } from './pending-task-verification.js';
import { canRecoverFailedVerification, canRecoverFailedRuntime } from './failed-verification-recovery.js';
import { createSqliteAttemptAccess } from './attempt-store.js';
import { readVerificationProcesses } from './verification-processes.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateWorkProcessIdentity } from '../../ports/work-resources.js';
import { GLOBAL_SETTINGS_ID } from '../../ports/state-store.js';
import { StorageError } from '../../ports/errors.js';
import { mapStateEvent, type PersistedStateEventRow } from '../../ports/events.js';
import type { WorkStartupRecoveryEvidence, WorkStartupRecoveryStore, WorkStartupRecoveryTarget } from '../../ports/work-startup-recovery.js';
import { createSqliteDispatchRecovery } from './dispatch-recovery.js';
import { createSqliteExecutionAccess } from './execution-store.js';
import { transactSqliteConsistentRead } from './state-store.js';
import type { SqliteStorageSession } from './session.js';
import { debugEvent } from '../../application/execution-debug.js';

const LIMIT = 128;
type RecoveryPhase = 'fenced' | 'observed' | 'recorded' | 'reprobed' | 'run_interrupted' | 'scan_limited' | 'failed';
interface AttemptRow {
  id: string; project_id: string; run_id: string; task_id: string; feature_id: string;
  owner_id: string; host_instance_id: string; execution_version: number; execution_stage: string;
  status: string; revision: number; started_at: number | null; created_at: number;
  input_snapshot: string;
}
interface LeaseRow {
  project_id: string; owner_id: string; host_instance_id: string; execution_version: number;
  process_identity: string | null; resource_kind: string; resource_key: string;
}

/** Reuses domain rows, diagnostic Artifact refs and transactional events; no second recovery database. */
export function createSqliteWorkStartupRecoveryStore(session: SqliteStorageSession,
  options: { readonly nowUtcMs?: () => number } = {}): WorkStartupRecoveryStore {
  const db = session.database;
  const now = options.nowUtcMs ?? Date.now;
  const dispatch = createSqliteDispatchRecovery(session, { nowUtcMs: now });
  const attempts = createSqliteAttemptAccess(session);
  // Explicit verification recovery may append check processes after a persisted fence.
  // Retain every historical identity, require the complete current trusted census,
  // and let the caller passively prove all old/new writers stopped again.
  function sameOrExtendedVerifierCensus(previous: WorkStartupRecoveryTarget['verificationProcesses'],
    current: WorkStartupRecoveryTarget['verificationProcesses'], projectId: string, attemptId: string): boolean {
    if (isDeepStrictEqual(previous, current)) return true;
    if (!current || current.length <= (previous?.length ?? 0)
      || !(previous ?? []).every(old => current.some(next => isDeepStrictEqual(old, next)))) return false;
    try { return isDeepStrictEqual(current, readVerificationProcesses(session, projectId, attemptId)); }
    catch { return false; }
  }
  function findEvent(phase: RecoveryPhase, id: string) {
    const row = db.prepare<[string, string], Omit<PersistedStateEventRow, 'payload'> & { payload: string }>(`SELECT
      id, sequence, event_type AS eventType, aggregate_type AS aggregateType, aggregate_id AS aggregateId,
      aggregate_revision AS aggregateRevision, project_id AS projectId, payload, occurred_at AS occurredAtUtcMs
      FROM state_events WHERE event_type IN ('work.recovery.updated', 'work.recovery.blocked')
      AND json_extract(payload, '$.phase') = ? AND COALESCE(attempt_id, aggregate_id) = ? LIMIT 1`)
      .get(phase, id === 'work-startup-recovery' ? GLOBAL_SETTINGS_ID : id);
    if (row) mapStateEvent({ ...row, payload: JSON.parse(row.payload) }, 'Work.startupRecovery.events');
    return row;
  }
  function findLatestObservation(id: string) {
    const row = db.prepare<[string], Omit<PersistedStateEventRow, 'payload'> & { payload: string }>(`SELECT
      id, sequence, event_type AS eventType, aggregate_type AS aggregateType, aggregate_id AS aggregateId,
      aggregate_revision AS aggregateRevision, project_id AS projectId, payload, occurred_at AS occurredAtUtcMs
      FROM state_events WHERE event_type IN ('work.recovery.updated', 'work.recovery.blocked')
      AND json_extract(payload, '$.phase') IN ('observed', 'recorded', 'reprobed')
      AND COALESCE(json_extract(payload, '$.observationKind'), '') <> 'expired_verification_settlement'
      AND attempt_id = ? ORDER BY sequence DESC LIMIT 1`).get(id);
    if (row) mapStateEvent({ ...row, payload: JSON.parse(row.payload) }, 'Work.startupRecovery.events');
    return row;
  }
  function hasRecordedObservation(id: string): boolean {
    return db.prepare<[string], { n: number }>(`SELECT COUNT(*) AS n FROM state_events
      WHERE event_type IN ('work.recovery.updated', 'work.recovery.blocked')
      AND json_extract(payload, '$.phase') IN ('recorded', 'reprobed') AND attempt_id = ?`).get(id)!.n > 0;
  }
  function event(phase: RecoveryPhase, projectId: string | null, runId: string | null,
    payload: object, attemptId: string | null = null, stage: string | null = null) {
    const timestamp = now();
    const aggregateId = runId ?? GLOBAL_SETTINGS_ID;
    const revision = projectId === null
      ? db.prepare<[string], { revision: number }>('SELECT revision FROM global_settings WHERE id = ?').get(GLOBAL_SETTINGS_ID)?.revision ?? 1
      : db.prepare<[string], { revision: number }>('SELECT revision FROM runs WHERE id = ?').get(aggregateId)!.revision;
    db.prepare(`INSERT INTO state_events (id, created_at, updated_at, revision, project_id, sequence,
      event_type, aggregate_type, aggregate_id, aggregate_revision, payload, occurred_at, run_id, attempt_id, execution_stage)
      VALUES (?, ?, ?, 1, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM state_events), ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), timestamp, timestamp, projectId, projectId === null ? 'work.recovery.blocked' : 'work.recovery.updated',
        projectId === null ? 'global_settings' : 'run', aggregateId,
        revision, JSON.stringify({ ...payload, phase }), timestamp, runId, attemptId, stage);
  }
  function assertRecoveryArtifact(id: string, projectId: string): void {
    const artifact = db.prepare<[string], { project_id: string; status: string }>(
      'SELECT project_id, status FROM artifacts WHERE id = ?',
    ).get(id);
    if (artifact === undefined || artifact.project_id !== projectId || artifact.status !== 'ready') {
      throw new TypeError('Recovery evidence Artifact is not ready in the same project');
    }
  }

  function isDeeplyEqualProcessIdentity(left: unknown, right: unknown): boolean {
    return isDeepStrictEqual(left, right);
  }
  function stoppedRuntimeEvidence(projectId: string, attemptId: string): { stopEvidenceRef: string } | object {
    const row = db.prepare(`SELECT s.result_ref FROM sessions s WHERE s.project_id=? AND s.attempt_id=?
      AND s.status='stopped' AND s.result_ref IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sessions live WHERE live.project_id=s.project_id
        AND live.attempt_id=s.attempt_id AND live.status<>'stopped')
      AND NOT EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=s.project_id
        AND l.owner_id=s.attempt_id AND l.state IN ('held','quarantined'))`)
      .get(projectId, attemptId) as { result_ref: string } | undefined;
    return row ? { stopEvidenceRef: row.result_ref } : {};
  }
  function supersededStoppedHistory(source: WorkStartupRecoveryEvidence): boolean {
    if (source.stopConfirmed !== true) return false;
    const row = db.prepare(`SELECT a.* FROM attempts a
      JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id AND t.feature_id=a.feature_id
      WHERE a.project_id=? AND a.id=? AND a.run_id=? AND a.status IN ('failed','cancelled','interrupted')
        AND t.execution_version>a.execution_version
        AND EXISTS (SELECT 1 FROM attempts successor JOIN sessions completed ON completed.attempt_id=successor.id
          AND completed.project_id=successor.project_id AND completed.status='stopped'
          WHERE successor.project_id=a.project_id AND successor.task_id=a.task_id AND successor.feature_id=a.feature_id
            AND successor.execution_version=t.execution_version
            AND ((t.status='passed' AND successor.status='succeeded')
              OR (t.status IN ('failed','pending') AND successor.status='failed'
                AND successor.error_kind='code_failure' AND successor.execution_stage='verification')))
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.project_id=a.project_id AND s.attempt_id=a.id AND s.status='stopped')
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.project_id=a.project_id AND s.attempt_id=a.id AND s.status<>'stopped')
        AND NOT EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=a.project_id AND l.owner_id=a.id)
        AND NOT EXISTS (SELECT 1 FROM git_operations g WHERE g.project_id=a.project_id AND g.attempt_id=a.id
          AND g.status IN ('pending','unknown'))
        AND NOT EXISTS (SELECT 1 FROM workspace_operations w WHERE w.project_id=a.project_id AND w.attempt_id=a.id
          AND w.status IN ('pending','reconcile_required'))`).get(source.projectId, source.attemptId, source.runId) as AttemptRow | undefined;
    if (!row) return false;
    const workspace = db.prepare('SELECT id FROM managed_workspaces WHERE project_id=? AND feature_id=?')
      .get(row.project_id, row.feature_id) as { id: string } | undefined;
    const writer = workspace && readCurrentWorkspaceWriter(session, row.project_id, workspace.id);
    if (!writer || writer.attempt_id === row.id) return false;
    const link = dispatch.link(row);
    if (link.gaps.some(gap => gap !== 'dispatch_generation_changed') || (link.claim && link.claim.state !== 'released')) return false;
    if (link.claim && db.prepare("SELECT id FROM execution_slot_claims WHERE claim_id=? AND state<>'released' LIMIT 1").get(link.claim.id)) return false;
    debugEvent('resume.history.superseded', { projectId: row.project_id, runId: row.run_id, attemptId: row.id,
      reason: 'stopped_replacement' });
    return true;
  }
  return {
    settleFailedVerificationDispatch(projectId, runId) {
      return session.transactWrite('Work.resumeRecovery.settleFailedVerificationDispatch', () => {
        const latest = db.prepare<[string, string], AttemptRow>(`SELECT * FROM attempts
          WHERE project_id=? AND run_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(projectId, runId);
        if (latest === undefined) return false;
        if (dispatch.releaseSettledCodeFailure(latest, now())) return true;

        // Restart recovery can legitimately leave a stopped verification
        // Attempt with no leases after the startup fence. Reclassify that
        // exact, owner-bound historical state as paused so recovery-only can
        // complete without requiring a second startup scan.
        const restartSettled = db.prepare<[string, string, string], { workspace_id: string; workspace_revision: number }>(`
          SELECT w.id AS workspace_id, w.revision AS workspace_revision
          FROM attempts a
          JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
          JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
          JOIN sessions s ON s.project_id=a.project_id AND s.attempt_id=a.id
          JOIN managed_workspaces w ON w.project_id=a.project_id AND w.feature_id=a.feature_id
          WHERE a.project_id=? AND a.run_id=? AND a.id=?
            AND a.status='failed' AND a.execution_stage='verification' AND a.error_kind='non_code_failure'
            AND r.status='interrupted' AND r.reason='restart_recovery'
            AND t.status='pending' AND s.status='stopped'
            AND w.status='retained'
            AND NOT EXISTS (SELECT 1 FROM workspace_leases l WHERE l.owner_id=a.id)
            AND NOT EXISTS (SELECT 1 FROM attempts n WHERE n.project_id=a.project_id
              AND n.task_id=a.task_id AND n.id<>a.id
              AND n.status IN ('preparing','executing','verifying'))
        `).get(projectId, runId, latest.id);
        if (restartSettled !== undefined) {
          const timestamp = now();
          db.prepare(`UPDATE runs SET status='paused', reason='infrastructure_error',
            revision=revision+1, updated_at=? WHERE project_id=? AND id=?
            AND status='interrupted' AND reason='restart_recovery'`)
            .run(timestamp, projectId, runId);
          return true;
        }

        // A verifier can finish with a durable stopped Session and an error
        // result while the three workspace leases remain quarantined until
        // expiry. This is a recoverable recording/verification failure, not
        // an active writer. Settle only the exact historical Attempt after
        // rechecking every identity and process condition in one transaction.
        const timestamp = now();
        const eligible = db.prepare<[string, string, string], {
          attempt_id: string; task_id: string; feature_id: string; execution_version: number;
          workspace_id: string; workspace_revision: number;
        }>(`SELECT a.id AS attempt_id, a.task_id, a.feature_id, a.execution_version,
          w.id AS workspace_id, w.revision AS workspace_revision
          FROM attempts a
          JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
          JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id AND t.feature_id=a.feature_id
          JOIN sessions s ON s.project_id=a.project_id AND s.attempt_id=a.id
          JOIN managed_workspaces w ON w.project_id=a.project_id AND w.feature_id=a.feature_id
          JOIN verification_batches b ON b.project_id=a.project_id AND b.attempt_id=a.id
          WHERE a.project_id=? AND a.run_id=? AND a.id=?
            AND a.status='failed' AND a.execution_stage='verification' AND a.error_kind='non_code_failure'
            AND a.diagnostic_ref IS NOT NULL
            AND r.status='paused' AND r.reason IN ('infrastructure_error','verification_infrastructure_error') AND r.pause_requested_at IS NULL
            AND t.status='pending' AND t.execution_version=a.execution_version
            AND s.status='stopped' AND s.stopped_at IS NOT NULL
            AND b.status <> 'passed'
            AND NOT EXISTS (SELECT 1 FROM attempts newer
              WHERE newer.project_id=a.project_id AND newer.task_id=a.task_id AND newer.id<>a.id
                AND (newer.execution_version>=a.execution_version
                  OR newer.status IN ('preparing','executing','verifying')))
            AND (SELECT COUNT(*) FROM workspace_leases l
              WHERE l.project_id=a.project_id AND l.owner_id=a.id
                AND l.state='quarantined')=3
            AND NOT EXISTS (SELECT 1 FROM workspace_leases l
              WHERE l.project_id=a.project_id AND l.owner_id=a.id
                AND (l.process_identity IS NOT NULL OR l.state<>'quarantined'))
            AND NOT EXISTS (SELECT 1 FROM git_operations g
              WHERE g.project_id=a.project_id AND g.attempt_id=a.id
                AND (g.status IN ('pending','unknown') OR g.delivery_status='pending'))
            AND NOT EXISTS (SELECT 1 FROM workspace_operations o
              WHERE o.workspace_id=w.id AND o.status IN ('pending','reconcile_required'))`)
          .get(projectId, runId, latest.id);
        debugEvent('resume.expiredVerificationSettlement', {
          projectId, runId, attemptId: latest.id,
          eligible: eligible !== undefined,
          attemptStatus: latest.status, executionStage: latest.execution_stage,
        });
        if (eligible === undefined) return false;
        const writer = readCurrentWorkspaceWriter(session, projectId, eligible.workspace_id);
        if (writer === null || writer.attempt_id !== latest.id || writer.run_id !== latest.run_id
          || writer.owner_id !== latest.owner_id || writer.host_instance_id !== latest.host_instance_id
          || writer.execution_version !== latest.execution_version) return false;
        db.prepare('DELETE FROM workspace_leases WHERE project_id=? AND owner_id=? AND execution_version=?')
          .run(projectId, latest.id, latest.execution_version);
        db.prepare(`UPDATE verification_batches SET status='error', ended_at=COALESCE(ended_at,?),
          revision=revision+1, updated_at=? WHERE project_id=? AND attempt_id=? AND status<>'passed'`)
          .run(timestamp, timestamp, projectId, latest.id);
        dispatch.releaseForAttempt(latest, timestamp);
        db.prepare(`UPDATE managed_workspaces SET status='retained', revision=revision+1, updated_at=?
          WHERE project_id=? AND id=? AND revision=? AND status<>'cleaned'`)
          .run(timestamp, projectId, eligible.workspace_id, eligible.workspace_revision);
        return true;
      });
    },
    fenceFailedVerificationTargets(projectId, targetKind, targetId) {
      return session.transactWrite('Work.resumeRecovery.fenceFailedVerification', () => {
        const filter = targetKind === 'run' ? 'a.run_id=?' : targetKind === 'feature' ? 'a.feature_id=?' : 'r.batch_id=?';
        // Occupancy recovery preserves the pause and does not authorize execution.
        const codeFailureReasons = targetKind === 'run'
          ? "'code_attempts_exhausted','rework_no_progress','work_blocked','work_reported_failed','task_verification_failed','infrastructure_error','verification_infrastructure_error','user_pause'"
          : "'code_attempts_exhausted','rework_no_progress','work_blocked','work_reported_failed','task_verification_failed','infrastructure_error','verification_infrastructure_error'";
        const restartTarget = targetKind === 'run'
          ? "OR (r.status='interrupted' AND r.reason='restart_recovery' AND r.pause_requested_at IS NULL)" : '';
        const rows = db.prepare<string[], AttemptRow>(`SELECT a.* FROM attempts a
          JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
          JOIN sessions s ON s.project_id=a.project_id AND s.attempt_id=a.id
          WHERE a.project_id=? AND ${filter} AND (r.status='paused' ${restartTarget}) AND s.status IN ('ended', 'stopped')
            AND ((r.reason IN ('infrastructure_error','verification_infrastructure_error') AND a.status='failed' AND a.error_kind='non_code_failure'
              AND a.execution_stage='verification' AND EXISTS (SELECT 1 FROM workspace_leases l
                WHERE l.project_id=a.project_id AND l.owner_id=a.id AND l.state='quarantined'))
              OR ((r.reason IN (${codeFailureReasons}) OR (r.status='interrupted' AND r.reason='restart_recovery')) AND a.status='failed'
                AND a.error_kind='code_failure' AND a.execution_stage='verification'
                AND (EXISTS (SELECT 1 FROM managed_workspaces w WHERE w.project_id=a.project_id
                  AND w.feature_id=a.feature_id AND (w.status='quarantined'
                    OR (r.status='interrupted' AND r.reason='restart_recovery' AND w.status='retained')))
                  OR EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=a.project_id
                    AND l.owner_id=a.id AND l.state='quarantined')))
              OR (r.reason='recording_failed' AND a.status='interrupted'
                AND a.execution_stage IN ('runtime', 'verification')
                AND EXISTS (SELECT 1 FROM sessions s WHERE s.project_id=a.project_id
                  AND s.attempt_id=a.id AND s.status IN ('ended', 'stopped') AND s.result_ref IS NOT NULL)
                AND EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=a.project_id
                  AND l.owner_id=a.id AND l.state='quarantined'))
              OR (r.reason IN ('user_pause', 'service_close') AND a.status='cancelled' AND a.execution_stage='runtime'
                AND NOT EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=a.project_id AND l.owner_id=a.id)
                AND EXISTS (SELECT 1 FROM managed_workspaces w WHERE w.project_id=a.project_id
                  AND w.feature_id=a.feature_id AND (w.status='quarantined' OR (r.reason='service_close' AND w.status='retained')))))
          ORDER BY a.id LIMIT ${LIMIT + 1}`).all(projectId, targetId);
        if (rows.length > LIMIT) throw new StorageError('conflict', 'Work.resumeRecovery', 'recovery_history_limit');
        const targets: WorkStartupRecoveryTarget[] = [];
        for (const row of rows) {
          const attempt = attempts.getAttempt(projectId, row.id);
          if (!canRecoverFailedVerification(session, attempt) && !canRecoverFailedRuntime(session, attempt)) continue;
          const leases = db.prepare<[string], LeaseRow & { state: string }>(
            'SELECT * FROM workspace_leases WHERE owner_id=? ORDER BY resource_kind,resource_key LIMIT 4').all(row.id);
          const gaps = [...dispatch.link(row).gaps];
          if (leases.length !== 3 || leases[0]?.resource_key !== 'global:execution'
            || leases[1]?.resource_key !== `project:${projectId}:work` || leases[2]?.resource_kind !== 'workspace'
            || leases.some(l => l.state !== 'quarantined' || l.project_id !== projectId || l.owner_id !== row.id
              || l.host_instance_id !== row.host_instance_id || l.execution_version !== row.execution_version
              || l.process_identity !== leases[0]?.process_identity)) gaps.push('incomplete_resource_group');
          let processIdentity = null;
          try {
            const raw = leases[0]?.process_identity;
            if (raw != null) {
              const { schemaVersion, ...identity } = JSON.parse(raw);
              if (schemaVersion !== 2) throw new Error('unsupported_process_identity');
              processIdentity = validateWorkProcessIdentity(identity);
            }
          } catch { gaps.push('invalid_process_identity'); }
          const workspace = db.prepare('SELECT id FROM managed_workspaces WHERE project_id=? AND feature_id=?')
            .get(projectId, row.feature_id) as { id: string } | undefined;
          const writer = workspace ? readCurrentWorkspaceWriter(session, projectId, workspace.id) : null;
          if (!writer || writer.owner_id !== row.owner_id || writer.host_instance_id !== row.host_instance_id
            || writer.execution_version !== row.execution_version || writer.run_id !== row.run_id
            || writer.attempt_id !== row.id) gaps.push('workspace_identity_mismatch');
          let verificationProcesses: ReturnType<typeof readVerificationProcesses> | undefined;
          try { verificationProcesses = readVerificationProcesses(session, projectId, row.id); }
          catch { gaps.push('verifier_process_census_incomplete'); }
          let target: WorkStartupRecoveryTarget = { projectId, runId: row.run_id, attemptId: row.id,
            ...(processIdentity === null ? stoppedRuntimeEvidence(projectId, row.id) : {}),
            owner: row.owner_id, hostInstanceId: row.host_instance_id, executionVersion: row.execution_version,
            executionStage: row.execution_stage, processIdentity, gaps,
            ...(verificationProcesses?.length ? { verificationProcesses } : {}) };
          const prior = findEvent('fenced', row.id);
          if (prior) {
            const old = JSON.parse(prior.payload) as WorkStartupRecoveryTarget;
            // Released leases no longer carry the old process identity. Preserve
            // the same fenced identity for a fresh passive stop probe, never a
            // takeover or a substitute identity. All immutable fences still match.
            if (targetKind === 'run' && leases.length === 0 && target.stopEvidenceRef !== undefined
              && old.processIdentity !== null && old.projectId === target.projectId && old.runId === target.runId
              && old.attemptId === target.attemptId && old.owner === target.owner
              && old.hostInstanceId === target.hostInstanceId && old.executionVersion === target.executionVersion
              && old.executionStage === target.executionStage
              && sameOrExtendedVerifierCensus(old.verificationProcesses, target.verificationProcesses, target.projectId, target.attemptId)) {
              target = { ...target, processIdentity: validateWorkProcessIdentity(old.processIdentity) };
              const incomplete = gaps.indexOf('incomplete_resource_group');
              if (incomplete >= 0) gaps.splice(incomplete, 1);
            }
            gaps.push(...old.gaps);
          } else event('fenced', projectId, row.run_id,
            { schemaVersion: 1, ...target, stopConfirmed: false, workspaceReconciled: false }, row.id, row.execution_stage);
          targets.push(target);
        }
        return targets;
      });
    },
    fence(options) {
      return session.transactWrite('Work.startupRecovery.fence', () => {
        const timestamp = now();
        if (options?.recoverUnstartedPlannerStops) {
          createSqliteExecutionAccess(session, { nowUtcMs: now }).recoverUnstartedPlannerStopsInTransaction(LIMIT);
        }
        const census = dispatch.fence(timestamp);
        const rows = db.prepare<string[], AttemptRow>(`SELECT a.* FROM attempts a
          JOIN runs r ON r.project_id = a.project_id AND r.id = a.run_id
          WHERE NOT (r.status = 'cancelled' AND NOT EXISTS
            (SELECT 1 FROM workspace_leases cancelled_l WHERE cancelled_l.owner_id = a.id
             AND cancelled_l.state IN ('held', 'quarantined')))
          AND (a.status IN ('preparing', 'executing', 'verifying') OR EXISTS
            (SELECT 1 FROM workspace_leases l WHERE l.owner_id = a.id
             AND l.state IN ('held', 'quarantined'))
            ${census.attemptIds.length === 0 ? '' : `OR a.id IN (${census.attemptIds.map(() => '?').join(',')})`})
          ORDER BY a.id LIMIT ${LIMIT + 1}`).all(...census.attemptIds);
        const runs = db.prepare<[], { id: string; project_id: string; revision: number; status: string }>(`SELECT id, project_id, revision, status
          FROM runs WHERE status IN ('queued', 'running', 'pausing', 'paused', 'cancelling', 'interrupted') ORDER BY id LIMIT ${LIMIT + 1}`).all();
        let limited = census.limited || rows.length > LIMIT || runs.length > LIMIT;
        const targets: WorkStartupRecoveryTarget[] = [];
        for (const row of rows.slice(0, LIMIT)) {
          if (!options?.isolatedRestore && (readPendingTaskPush(session, row.project_id, row.id)
            || readPendingTaskCommit(session, row.project_id, row.run_id)?.id === row.id
            || readPendingTaskVerification(session, row.project_id, row.run_id)?.id === row.id)) {
            // Keep the stopped verification identity for an explicit delivery retry.
            // Quarantine still blocks dispatch; only the trusted resume path may
            // prove stop/source/approval, push, and finalize this same Attempt.
            db.prepare(`UPDATE workspace_leases SET state='quarantined',revision=revision+1,updated_at=?
              WHERE project_id=? AND owner_id=? AND host_instance_id=? AND execution_version=? AND state='held'`)
              .run(timestamp, row.project_id, row.id, row.host_instance_id, row.execution_version);
            continue;
          }
          const leases = db.prepare<[string], LeaseRow>('SELECT * FROM workspace_leases WHERE owner_id = ? ORDER BY resource_kind, resource_key LIMIT 4').all(row.id);
          const gaps: string[] = [...(census.gaps.get(row.id) ?? dispatch.link(row).gaps)];
          if (leases.length !== 3 || leases[0]?.resource_key !== 'global:execution'
            || leases[1]?.resource_key !== `project:${row.project_id}:work` || leases[2]?.resource_kind !== 'workspace') gaps.push('incomplete_resource_group');
          if (leases.some(l => l.project_id !== row.project_id || l.owner_id !== row.id
            || l.host_instance_id !== row.host_instance_id || l.execution_version !== row.execution_version)) gaps.push('lease_identity_mismatch');
          if (leases.some(l => l.process_identity !== leases[0]?.process_identity)) gaps.push('process_identity_mismatch');
          let processIdentity = null;
          try {
            const raw = leases[0]?.process_identity;
            if (raw !== null && raw !== undefined) {
              const { schemaVersion, ...identity } = JSON.parse(raw);
              if (schemaVersion !== 2) throw new Error('unsupported_process_identity');
              processIdentity = validateWorkProcessIdentity(identity);
            }
          } catch { gaps.push('invalid_process_identity'); }
          /* P05-1 / F-010：planning Attempt 额外核对输入快照绑定、候选发布与审计
           * 水位（任一漂移都作为 gap 保留隔离，不从原生历史或租约过期推断安全）。 */
          try {
            const snapshot = JSON.parse(row.input_snapshot) as { candidateId?: unknown; purpose?: unknown };
            if (snapshot?.purpose === 'planning' && typeof snapshot.candidateId === 'string') {
              const context = db.prepare<[string, string], { planning_task_id: string; candidate_id: string;
                status: string; candidate_artifact_id: string | null }>(
                'SELECT planning_task_id, candidate_id, status, candidate_artifact_id FROM planning_contexts WHERE project_id = ? AND run_id = ?',
              ).get(row.project_id, row.run_id);
              if (context === undefined || context.planning_task_id !== row.task_id
                || context.candidate_id !== snapshot.candidateId) gaps.push('planning_context_binding_mismatch');
              else if (context.candidate_artifact_id !== null
                && !db.prepare<[string, string], { n: number }>(
                  "SELECT COUNT(*) AS n FROM artifacts WHERE project_id = ? AND id = ? AND status = 'ready'",
                ).get(row.project_id, context.candidate_artifact_id)!.n) gaps.push('planning_candidate_artifact_missing');
              const sessionRow = db.prepare<[string], { status: string; recording_watermark: number | null }>(
                'SELECT status, recording_watermark FROM sessions WHERE attempt_id = ?').get(row.id);
              if (sessionRow !== undefined && sessionRow.status !== 'reserved' && sessionRow.recording_watermark === null) {
                gaps.push('planning_recording_watermark_missing');
              }
            }
          } catch { gaps.push('planning_input_snapshot_invalid'); }
          const workspace = db.prepare<[string, string], { id: string; project_id: string; owner_id: string; host_instance_id: string; execution_version: number; revision: number; run_id: string; attempt_id: string }>(
            'SELECT id, project_id, revision, owner_id, host_instance_id, execution_version, run_id, attempt_id FROM managed_workspaces WHERE project_id = ? AND feature_id = ?')
            .get(row.project_id, row.feature_id);
          const writer = workspace === undefined ? null : readCurrentWorkspaceWriter(session, row.project_id, workspace.id);
          const untouchedPriorWorkspace = workspace !== undefined
            && isUnstartedClaimBeforeWorkspacePreparation(session, row.project_id, workspace.id, row.id);
          if (workspace && (!writer || writer.owner_id !== row.owner_id || writer.host_instance_id !== row.host_instance_id
            || writer.execution_version !== row.execution_version || writer.run_id !== row.run_id
            || writer.attempt_id !== row.id)
            && !untouchedPriorWorkspace) gaps.push('workspace_identity_mismatch');
          let verificationProcesses: ReturnType<typeof readVerificationProcesses> | undefined = undefined;
          try { verificationProcesses = readVerificationProcesses(session, row.project_id, row.id); }
          catch { gaps.push('verifier_process_census_incomplete'); }
          const target: WorkStartupRecoveryTarget = { projectId: row.project_id, runId: row.run_id, attemptId: row.id,
            ...(processIdentity === null ? stoppedRuntimeEvidence(row.project_id, row.id) : {}),
            ...(verificationProcesses?.length ? { verificationProcesses } : {}),
            owner: row.owner_id, hostInstanceId: row.host_instance_id, executionVersion: row.execution_version,
            executionStage: row.execution_stage, processIdentity, gaps };
          const fenced = findEvent('fenced', row.id);
          if (fenced) {
            const previous = JSON.parse(fenced.payload) as WorkStartupRecoveryTarget & { processIdentity: unknown; gaps: unknown };
            if (previous.projectId !== target.projectId || previous.runId !== target.runId
              || previous.attemptId !== target.attemptId || previous.owner !== target.owner
              || previous.hostInstanceId !== target.hostInstanceId || previous.executionVersion !== target.executionVersion
              || previous.executionStage !== target.executionStage
              || !isDeepStrictEqual(previous.processIdentity, processIdentity)
              || !sameOrExtendedVerifierCensus(previous.verificationProcesses, target.verificationProcesses, target.projectId, target.attemptId) || !Array.isArray(previous.gaps)) {
              throw new TypeError('Persisted recovery fence changed');
            }
            gaps.push(...previous.gaps);
          } else {
            // Advance the Task fence, never mutate the immutable historical Attempt identity.
            const terminal = !['preparing', 'executing', 'verifying', 'interrupted'].includes(row.status);
            const changed = terminal ? { changes: 0 } : db.prepare(`UPDATE tasks SET execution_version = execution_version + 1,
              revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? AND execution_version = ?
                AND execution_version < ${Number.MAX_SAFE_INTEGER}`)
              .run(timestamp, row.project_id, row.task_id, row.execution_version);
            // Isolated restores only fence legacy attempts. No local execution or delivery may be authorized.
            const historical = options?.isolatedRestore ? undefined : attempts.getAttempt(row.project_id, row.id);
            if (terminal && (!historical || (!canRecoverFailedVerification(session, historical) && !canRecoverFailedRuntime(session, historical)))) {
              gaps.push('terminal_attempt_reconciliation_required');
            }
            else if (!terminal && changed.changes === 0) gaps.push('task_version_mismatch');
            if (['preparing', 'executing', 'verifying'].includes(row.status)) {
              db.prepare(`UPDATE attempts SET status = 'interrupted', error_kind = COALESCE(error_kind, 'runtime'),
                ended_at = COALESCE(ended_at, ?), revision = revision + 1, updated_at = ?
                WHERE project_id = ? AND id = ? AND owner_id = ? AND host_instance_id = ? AND execution_version = ?`)
                .run(Math.max(timestamp, row.started_at ?? row.created_at), timestamp, row.project_id, row.id,
                  row.owner_id, row.host_instance_id, row.execution_version);
            }
            event('fenced', row.project_id, row.run_id,
              { schemaVersion: 1, ...target, stopConfirmed: false, workspaceReconciled: false }, row.id, row.execution_stage);
          }
          db.prepare(`UPDATE workspace_leases SET state = 'quarantined', revision = revision + 1, updated_at = ?
            WHERE project_id = ? AND owner_id = ? AND host_instance_id = ? AND execution_version = ? AND state <> 'quarantined'`)
            .run(timestamp, row.project_id, row.id, row.host_instance_id, row.execution_version);
          const workspaceOwnerActive = writer !== null && db.prepare<[string], { id: string }>(
            "SELECT id FROM attempts WHERE id = ? AND status IN ('preparing', 'executing', 'verifying') LIMIT 1",
          ).get(writer.attempt_id) !== undefined;
          if (workspace && !workspaceOwnerActive && !untouchedPriorWorkspace) {
            db.prepare(`UPDATE managed_workspaces SET status = 'quarantined', revision = revision + 1, updated_at = ?
              WHERE project_id = ? AND id = ? AND revision = ? AND status <> 'cleaned'`)
              .run(timestamp, workspace.project_id, workspace.id, workspace.revision);
          }
          if (!hasRecordedObservation(row.id)) targets.push(target);
        }
        for (const run of runs.slice(0, LIMIT)) {
          // A queued authorization with no claim has no old execution to resume. Keep it
          // available after the gate; scanning itself never dispatches it or starts Runtime.
          const hasAttempt = db.prepare('SELECT id FROM attempts WHERE run_id = ? LIMIT 1').get(run.id);
          if ((run.status === 'queued' && !hasAttempt) || run.status === 'paused' || run.status === 'interrupted' || run.status === 'cancelling') continue;
          db.prepare(`UPDATE runs SET status = 'interrupted', reason = 'restart_recovery',
            revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?`).run(timestamp, run.project_id, run.id);
          event('run_interrupted', run.project_id, run.id,
            { schemaVersion: 1, reason: 'restart_recovery' });
        }
        // Reuse durable stop observations until Git/workspace/recording reconciliation has completed.
        // Historical observations for a different current workspace or dispatch generation grant no authority.
        const recordedRows = db.prepare<[], { payload: string }>(`SELECT e.payload FROM state_events e
          JOIN attempts a ON a.id = e.attempt_id
          JOIN runs r ON r.project_id = a.project_id AND r.id = a.run_id
          LEFT JOIN managed_workspaces w ON w.project_id = a.project_id AND w.feature_id = a.feature_id
          WHERE e.event_type = 'work.recovery.updated' AND json_extract(e.payload, '$.phase') IN ('recorded', 'reprobed')
            AND e.sequence = (SELECT MAX(latest.sequence) FROM state_events latest
              WHERE latest.event_type = 'work.recovery.updated' AND latest.attempt_id = e.attempt_id
                AND json_extract(latest.payload, '$.phase') IN ('recorded', 'reprobed'))
            AND (a.status = 'interrupted' OR (a.status='cancelled' AND a.execution_stage='runtime'
              AND r.status='paused' AND r.reason='user_pause') OR (a.status = 'failed' AND a.error_kind = 'non_code_failure'
              AND a.execution_stage = 'verification' AND r.status = 'paused' AND r.reason IN ('infrastructure_error','verification_infrastructure_error')
              AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = a.task_id AND t.project_id = a.project_id
                AND t.status = 'pending' AND t.execution_version = a.execution_version))
              OR (a.status='failed' AND a.execution_stage='runtime' AND r.status='paused'
                AND (r.reason='runtime_failed' OR (r.reason='category_not_switchable' AND a.error_kind='process'))
                AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.project_id=a.project_id
                  AND t.status='failed' AND t.execution_version=a.execution_version)))
            AND NOT (r.status = 'cancelled' AND NOT EXISTS
              (SELECT 1 FROM workspace_leases cancelled_l WHERE cancelled_l.owner_id = a.id
               AND cancelled_l.state IN ('held', 'quarantined')))
            AND (w.id IS NULL OR COALESCE((SELECT writer.attempt_id FROM state_events writer
              WHERE writer.project_id = w.project_id AND writer.aggregate_id = w.feature_id
                AND writer.event_type = 'workspace.operation_updated' ORDER BY writer.sequence DESC LIMIT 1), w.attempt_id) = a.id)
            AND NOT EXISTS (SELECT 1 FROM run_dispatch_claims c WHERE c.run_id = a.run_id
              AND c.state IN ('held', 'quarantined') AND c.id IS NOT json_extract(
                (SELECT receipt FROM task_claim_receipts WHERE attempt_id = a.id), '$.dispatch.claimId'))
            AND NOT (r.status = 'paused' AND COALESCE(w.status, '') = 'retained'
              AND NOT EXISTS (SELECT 1 FROM workspace_leases l WHERE l.owner_id = a.id))
          ORDER BY e.sequence LIMIT ${LIMIT + 1}`).all();
        limited ||= recordedRows.length > LIMIT;
        if (limited && !findEvent('scan_limited', 'work-startup-recovery')) {
          event('scan_limited', null, null, { schemaVersion: 1, limit: LIMIT });
        }
        const reconcilable = recordedRows.slice(0, LIMIT).map(row => JSON.parse(row.payload) as WorkStartupRecoveryEvidence);
        const pendingIds = new Set([...targets, ...reconcilable].map(target => target.attemptId));
        const missingEvidence = rows.slice(0, LIMIT).some(row => !pendingIds.has(row.id));
        return { targets, limited, retained: rows.length > 0, dispatchBlocked: census.blocked || missingEvidence, reconcilable };
      });
    },
    readObservation(target) {
      const row = findLatestObservation(target.attemptId);
      if (!row) return null;
      const { phase: _phase, evidenceRef: _ref, ...evidence } = JSON.parse(row.payload) as WorkStartupRecoveryEvidence & { phase: string; evidenceRef: string | null };
      const { schemaVersion: _schema, kind: _kind, stopConfirmed: _stopped, observedAtUtcMs: _at,
        workspaceReconciled: _workspace, stopEvidenceRef: _stopRef, observationRevision: _revision, observationKind: _observationKind,
        previousObservationAtUtcMs: _previousObservationAt, gaps, verificationProcesses: oldVerifierProcesses, ...identity } = evidence;
      const { gaps: currentGaps, stopEvidenceRef: _currentStopRef, verificationProcesses: currentVerifierProcesses, ...currentIdentity } = target;
      if (!isDeepStrictEqual(identity, currentIdentity)
        || !sameOrExtendedVerifierCensus(oldVerifierProcesses, currentVerifierProcesses, target.projectId, target.attemptId)
        || currentGaps.some(gap => !gaps.includes(gap))) {
        debugEvent('resume.observation.mismatch', { attemptId: target.attemptId,
          gaps: [...new Set([...Object.keys(identity), ...Object.keys(currentIdentity)])]
            .filter(key => !isDeepStrictEqual((identity as unknown as Record<string, unknown>)[key],
              (currentIdentity as unknown as Record<string, unknown>)[key])),
          before: { gaps }, after: { gaps: currentGaps } });
        throw new TypeError('Recovery observation identity changed');
      }
      return evidence;
    },
    observed(evidence: WorkStartupRecoveryEvidence, evidenceRef: string | null) {
      session.transactWrite('Work.startupRecovery.observed', () => {
        const row = db.prepare<[string], AttemptRow>('SELECT * FROM attempts WHERE id = ?').get(evidence.attemptId);
        if (!row || row.project_id !== evidence.projectId
          || row.run_id !== evidence.runId
          || row.owner_id !== evidence.owner || row.host_instance_id !== evidence.hostInstanceId
          || row.execution_version !== evidence.executionVersion || row.execution_stage !== evidence.executionStage
          || evidence.schemaVersion !== 1 || evidence.kind !== 'work-startup-recovery'
          || evidence.workspaceReconciled !== false || !Array.isArray(evidence.gaps)
          || (evidence.observationKind !== undefined && !['initial', 'reprobe'].includes(evidence.observationKind))) {
          throw new TypeError('Recovery observation identity changed');
        }
        const phase = (evidence.observationRevision ?? 1) > 1 || evidence.observationKind === 'reprobe'
          ? 'reprobed' : evidenceRef === null ? 'observed' : 'recorded';
        if (phase !== 'reprobed' && findEvent(phase, row.id)) return;
        const fenced = findEvent('fenced', row.id);
        if (!fenced) throw new TypeError('Recovery fence is missing');
        const fencedPayload = JSON.parse(fenced.payload) as WorkStartupRecoveryTarget & { processIdentity: unknown; gaps: unknown };
        const priorRow = findLatestObservation(row.id);
        const prior = priorRow ? JSON.parse(priorRow.payload) as WorkStartupRecoveryEvidence : null;
        const reusedPlanningStop = evidence.stopConfirmed && evidence.stopEvidenceRef !== undefined
          && prior?.stopConfirmed === true && prior.stopEvidenceRef === evidence.stopEvidenceRef
          && db.prepare("SELECT s.id FROM sessions s JOIN attempts a ON a.id=s.attempt_id WHERE a.id=? AND s.status='stopped' AND s.result_ref=? AND json_extract(a.input_snapshot,'$.purpose')='planning'")
            .get(row.id, evidence.stopEvidenceRef) !== undefined;
        if (fencedPayload.projectId !== evidence.projectId || fencedPayload.runId !== evidence.runId
          || fencedPayload.attemptId !== evidence.attemptId || fencedPayload.owner !== evidence.owner
          || fencedPayload.hostInstanceId !== evidence.hostInstanceId
          || fencedPayload.executionVersion !== evidence.executionVersion
          || fencedPayload.executionStage !== evidence.executionStage
          || !isDeeplyEqualProcessIdentity(fencedPayload.processIdentity, evidence.processIdentity)
          || !sameOrExtendedVerifierCensus(fencedPayload.verificationProcesses, evidence.verificationProcesses, evidence.projectId, evidence.attemptId)
          || !Array.isArray(fencedPayload.gaps) || (!reusedPlanningStop && fencedPayload.gaps.some(gap => !evidence.gaps.includes(String(gap))))) {
          debugEvent('startup.observation.fence_mismatch', { projectId: evidence.projectId,
            runId: evidence.runId, attemptId: evidence.attemptId,
            gaps: ['projectId','runId','attemptId','owner','hostInstanceId','executionVersion','executionStage','processIdentity']
              .filter(key => !isDeepStrictEqual((fencedPayload as unknown as Record<string, unknown>)[key],
                (evidence as unknown as Record<string, unknown>)[key])),
            confirmed: sameOrExtendedVerifierCensus(fencedPayload.verificationProcesses,
              evidence.verificationProcesses, evidence.projectId, evidence.attemptId),
            reasons: Array.isArray(fencedPayload.gaps) ? fencedPayload.gaps.filter(gap => !evidence.gaps.includes(String(gap))) : [],
          });
          throw new TypeError('Recovery process identity changed');
        }
        if (evidenceRef !== null) {
          assertRecoveryArtifact(evidenceRef, evidence.projectId);
          if (row.status === 'interrupted') {
            db.prepare('UPDATE attempts SET diagnostic_ref = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? AND owner_id = ? AND host_instance_id = ? AND execution_version = ?')
              .run(evidenceRef, now(), row.project_id, row.id, row.owner_id, row.host_instance_id, row.execution_version);
          }
        }
        event(phase, row.project_id, row.run_id,
          { ...evidence, evidenceRef }, row.id, row.execution_stage);
      });
    },
    failed() {
      session.transactWrite('Work.startupRecovery.failed', () => {
        event('failed', null, null, { schemaVersion: 1, reason: 'recovery_failed' });
      });
    },
    /** P05-1 / F-010：规划恢复已补完（或已判定证据不足）的终态 planning Run/
     * Attempt——终态现场由规划窗口诊断拥有，通用逐个核对不再改写。 */
    planningCompletionFinalized(attemptId: string): boolean {
      const row = db.prepare<[string], AttemptRow & { run_status?: string }>('SELECT a.* FROM attempts a WHERE a.id = ?').get(attemptId);
      if (row === undefined || !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(row.status)) return false;
      try {
        const snapshot = JSON.parse(row.input_snapshot) as { purpose?: unknown };
        if (snapshot?.purpose !== 'planning') return false;
      } catch { return false; }
      const run = db.prepare<[string], { status: string }>('SELECT status FROM runs WHERE id = ?').get(row.run_id);
      if (row.status === 'interrupted') {
        // A recovered old Attempt remains interrupted after a newer Attempt succeeds.
        // Its verified stopped observation is audit history, not a new recovery owner.
        if (run?.status !== 'succeeded') return false;
        const observation = findLatestObservation(row.id);
        if (!observation) return false;
        const evidence = JSON.parse(observation.payload) as WorkStartupRecoveryEvidence;
        if (!evidence.stopConfirmed || evidence.gaps.length
          || !db.prepare("SELECT id FROM sessions WHERE attempt_id=? AND (status='stopped' OR (status='ended' AND ?=1)) AND (? IS NULL OR result_ref=?)")
            .get(row.id, evidence.processIdentity !== null ? 1 : 0, evidence.stopEvidenceRef ?? null, evidence.stopEvidenceRef ?? null)
          || db.prepare("SELECT id FROM sessions WHERE attempt_id=? AND status NOT IN ('stopped','ended') LIMIT 1").get(row.id)
          || db.prepare("SELECT id FROM workspace_leases WHERE owner_id=? AND state IN ('held','quarantined') LIMIT 1").get(row.id)
          || db.prepare("SELECT id FROM run_dispatch_claims WHERE run_id=? AND state<>'released' LIMIT 1").get(row.run_id)
          || db.prepare("SELECT id FROM execution_slot_claims WHERE run_id=? AND state<>'released' LIMIT 1").get(row.run_id)) return false;
        const link = dispatch.link(row);
        if (link.gaps.length || link.claim && link.claim.state !== 'released') return false;
        return db.prepare("SELECT id FROM attempts WHERE run_id=? AND number>(SELECT number FROM attempts WHERE id=?) AND status='succeeded' LIMIT 1")
          .get(row.run_id, row.id) !== undefined;
      }
      return run !== undefined && ['succeeded', 'failed', 'cancelled'].includes(run.status);
    },
    loadRunReceiptBacklogSources(projectId, targetKind, targetId) {
      const targetFilter = targetKind === 'run' ? 'AND a.run_id = ?'
        : targetKind === 'feature' ? 'AND a.feature_id = ?' : 'AND r.batch_id = ?';
      const read = () => {
        const rows = db.prepare<string[], { payload: string }>(`SELECT e.payload FROM state_events e
          JOIN attempts a ON a.id = e.attempt_id
          JOIN runs r ON r.project_id = a.project_id AND r.id = a.run_id
          WHERE e.event_type = 'work.recovery.updated'
            AND json_extract(e.payload, '$.phase') IN ('recorded', 'reprobed')
            AND e.sequence = (SELECT MAX(latest.sequence) FROM state_events latest
              WHERE latest.event_type = 'work.recovery.updated' AND latest.attempt_id = e.attempt_id
                AND json_extract(latest.payload, '$.phase') IN ('recorded', 'reprobed'))
            AND a.project_id = ?
            AND r.status IN ('interrupted', 'paused')
            ${targetFilter}
            AND ((a.status='cancelled' AND a.execution_stage='runtime' AND r.status='paused' AND r.reason IN ('user_pause', 'service_close'))
              OR (a.status = 'failed' AND a.execution_stage = 'runtime' AND r.status = 'paused'
                AND (r.reason = 'runtime_failed' OR (r.reason='category_not_switchable' AND a.error_kind='process')))
              OR (a.status = 'interrupted' AND a.execution_stage = 'verification' AND r.status IN ('paused', 'interrupted')
                AND NOT EXISTS (SELECT 1 FROM git_operations g WHERE g.project_id=a.project_id
                  AND g.run_id=a.run_id AND g.status='pending'))
              OR (a.status = 'interrupted' AND EXISTS (SELECT 1 FROM git_operations g WHERE g.project_id = a.project_id
              AND g.attempt_id = a.id AND g.run_id = a.run_id AND g.status = 'pending'
              AND g.operation_type = 'task_commit')))
          ORDER BY e.sequence LIMIT ${LIMIT + 1}`).all(projectId, targetId) as { payload: string }[];
        if (rows.length > LIMIT) throw new StorageError('conflict', 'WorkStartupRecovery.backlog', 'recovery_history_limit');
        return rows.map(row => JSON.parse(row.payload) as WorkStartupRecoveryEvidence)
          .filter(source => !supersededStoppedHistory(source));
      };
      return db.inTransaction ? read() : transactSqliteConsistentRead(session, 'WorkStartupRecovery.backlog', read);
    },
  };
}
