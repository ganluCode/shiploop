import type { AttemptRecord } from '../../ports/attempt-store.js';
import type { SqliteStorageSession } from './session.js';

/** Metadata eligibility only. Independent stop, artifact and workspace verification are still mandatory. */
export function canRecoverFailedRuntime(session: SqliteStorageSession, attempt: AttemptRecord): boolean {
  // A recording publication failure can fence a runtime Attempt as
  // interrupted while the Task is still marked running.  That state is a
  // recoverable historical intermediate, provided the stopped Session and
  // recording result are durable and no newer Attempt exists.
  if (attempt.status === 'interrupted' && attempt.executionStage === 'runtime') {
    return session.database.prepare(`SELECT a.id FROM attempts a
      JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
      JOIN sessions s ON s.project_id=a.project_id AND s.attempt_id=a.id
      WHERE a.project_id=? AND a.id=? AND r.status='paused' AND r.reason='recording_failed'
        AND s.status IN ('ended','stopped') AND s.result_ref IS NOT NULL
        AND EXISTS (SELECT 1 FROM tasks t WHERE t.project_id=a.project_id AND t.id=a.task_id
          AND t.feature_id=a.feature_id AND t.status IN ('running','pending','failed'))
        AND NOT EXISTS (SELECT 1 FROM attempts newer WHERE newer.project_id=a.project_id
          AND newer.task_id=a.task_id AND newer.id<>a.id
          AND (newer.execution_version>=a.execution_version
            OR newer.status IN ('preparing','executing','verifying')))`).get(attempt.projectId, attempt.id) !== undefined;
  }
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
  // Recording publication can fail after the verifier/runtime has already
  // stopped.  The Attempt is fenced as interrupted, but its resources still
  // need the same trusted stop reconciliation before the Planner can retire.
  if (attempt.status === 'interrupted' && attempt.executionStage === 'verification') {
    return session.database.prepare(`SELECT a.id FROM attempts a
      JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
      JOIN sessions s ON s.project_id=a.project_id AND s.attempt_id=a.id
      JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id AND t.feature_id=a.feature_id
      WHERE a.project_id=? AND a.id=? AND r.status='paused' AND r.reason='recording_failed'
        AND s.status='stopped' AND s.result_ref IS NOT NULL
        AND t.status IN ('pending','failed')
        AND NOT EXISTS (SELECT 1 FROM attempts newer WHERE newer.project_id=a.project_id
          AND newer.task_id=a.task_id AND newer.id<>a.id
          AND (newer.execution_version>=a.execution_version
            OR newer.status IN ('preparing','executing','verifying')))`).get(attempt.projectId, attempt.id) !== undefined;
  }
  if (attempt.status !== 'failed' || !['non_code_failure', 'code_failure'].includes(attempt.errorKind ?? '')
    || attempt.executionStage !== 'verification') return false;
  return attempt.errorKind === 'non_code_failure' && session.database.prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.project_id=t.project_id AND r.id=?
    WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.status='pending' AND t.execution_version=?
      AND r.status='paused' AND r.reason IN ('infrastructure_error','verification_infrastructure_error')
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
        AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
    .get(attempt.runId, attempt.projectId, attempt.taskId, attempt.featureId, attempt.executionVersion,
      attempt.id, attempt.executionVersion) !== undefined
    || attempt.errorKind === 'code_failure' && session.database.prepare(`SELECT t.id FROM tasks t
      JOIN runs r ON r.project_id=t.project_id AND r.id=?
      JOIN sessions s ON s.project_id=t.project_id AND s.attempt_id=?
      WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.execution_version=?
        AND ((r.status='paused' AND ((t.status='failed' AND r.reason IN ('code_attempts_exhausted','rework_no_progress','work_blocked','work_reported_failed','task_verification_failed'))
          OR (t.status='pending' AND r.reason IN ('infrastructure_error','verification_infrastructure_error','user_pause'))))
          OR (r.status='interrupted' AND r.reason='restart_recovery' AND t.status='pending'
            AND r.pause_requested_at IS NULL))
        AND s.status='stopped' AND s.result_ref IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
          AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
      .get(attempt.runId, attempt.id, attempt.projectId, attempt.taskId, attempt.featureId,
        attempt.executionVersion, attempt.id, attempt.executionVersion) !== undefined;
}
