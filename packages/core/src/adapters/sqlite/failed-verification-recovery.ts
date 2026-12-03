import type { AttemptRecord } from '../../ports/attempt-store.js';
import type { SqliteStorageSession } from './session.js';

/** Metadata eligibility only. Independent stop, artifact and workspace verification are still mandatory. */
export function canRecoverFailedRuntime(session: SqliteStorageSession, attempt: AttemptRecord): boolean {
  if (attempt.status === 'cancelled' && attempt.executionStage === 'runtime' && attempt.diagnosticRef !== null) {
    return session.database.prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.project_id=t.project_id AND r.id=?
      JOIN sessions s ON s.project_id=t.project_id AND s.attempt_id=?
      WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.status='cancelled' AND t.execution_version=?
        AND r.status='paused' AND r.reason IN ('user_pause', 'service_close') AND s.status='stopped' AND s.result_ref IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
          AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
      .get(attempt.runId, attempt.id, attempt.projectId, attempt.taskId, attempt.featureId,
        attempt.executionVersion, attempt.id, attempt.executionVersion) !== undefined;
  }
  if (attempt.status !== 'failed' || attempt.executionStage !== 'runtime' || attempt.diagnosticRef === null
    || !['provider', 'configuration', 'runtime', 'non_code_failure', 'process'].includes(attempt.errorKind ?? '')) return false;
  return session.database.prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.project_id=t.project_id AND r.id=?
    JOIN sessions s ON s.project_id=t.project_id AND s.attempt_id=?
    WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.status='failed' AND t.execution_version=?
      AND r.status='paused' AND s.status='stopped' AND s.result_ref IS NOT NULL
      AND ((r.reason='runtime_failed' AND s.result_ref=?)
        OR (r.reason='category_not_switchable' AND ?='process'))
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
        AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
    .get(attempt.runId, attempt.id, attempt.projectId, attempt.taskId, attempt.featureId, attempt.executionVersion,
      attempt.diagnosticRef, attempt.errorKind, attempt.id, attempt.executionVersion) !== undefined;
}

/** Only the latest failed verifier may recover occupancy; failures and counters remain historical facts. */
export function canRecoverFailedVerification(session: SqliteStorageSession, attempt: AttemptRecord): boolean {
  if (attempt.status !== 'failed' || !['non_code_failure', 'code_failure'].includes(attempt.errorKind ?? '')
    || attempt.executionStage !== 'verification') return false;
  return attempt.errorKind === 'non_code_failure' && session.database.prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.project_id=t.project_id AND r.id=?
    WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.status='pending' AND t.execution_version=?
      AND r.status='paused' AND r.reason='infrastructure_error'
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
        AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
    .get(attempt.runId, attempt.projectId, attempt.taskId, attempt.featureId, attempt.executionVersion,
      attempt.id, attempt.executionVersion) !== undefined
    || attempt.errorKind === 'code_failure' && session.database.prepare(`SELECT t.id FROM tasks t
      JOIN runs r ON r.project_id=t.project_id AND r.id=?
      JOIN sessions s ON s.project_id=t.project_id AND s.attempt_id=?
      WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.execution_version=?
        AND ((r.status='paused' AND ((t.status='failed' AND r.reason IN ('code_attempts_exhausted','rework_no_progress','work_blocked','work_reported_failed','task_verification_failed'))
          OR (t.status='pending' AND r.reason IN ('infrastructure_error','user_pause'))))
          OR (r.status='interrupted' AND r.reason='restart_recovery' AND t.status='pending'
            AND r.pause_requested_at IS NULL))
        AND s.status='stopped' AND s.result_ref IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
          AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
      .get(attempt.runId, attempt.id, attempt.projectId, attempt.taskId, attempt.featureId,
        attempt.executionVersion, attempt.id, attempt.executionVersion) !== undefined;
}
