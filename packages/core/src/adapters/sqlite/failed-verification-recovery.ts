import type { AttemptRecord } from '../../ports/attempt-store.js';
import type { SqliteStorageSession } from './session.js';

/** Metadata eligibility only. Independent stop, artifact and workspace verification are still mandatory. */
export function canRecoverFailedRuntime(session: SqliteStorageSession, attempt: AttemptRecord): boolean {
  if (attempt.status !== 'failed' || attempt.executionStage !== 'runtime' || attempt.diagnosticRef === null
    || !['provider', 'configuration', 'runtime', 'non_code_failure'].includes(attempt.errorKind ?? '')) return false;
  return session.database.prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.project_id=t.project_id AND r.id=?
    JOIN sessions s ON s.project_id=t.project_id AND s.attempt_id=?
    WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.status='failed' AND t.execution_version=?
      AND r.status='paused' AND r.reason='runtime_failed' AND s.status='stopped' AND s.result_ref=?
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
        AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
    .get(attempt.runId, attempt.id, attempt.projectId, attempt.taskId, attempt.featureId, attempt.executionVersion,
      attempt.diagnosticRef, attempt.id, attempt.executionVersion) !== undefined;
}

/** A failed verifier keeps its historical fence; only the same pending Task may recover its occupancy. */
export function canRecoverFailedVerification(session: SqliteStorageSession, attempt: AttemptRecord): boolean {
  if (attempt.status !== 'failed' || attempt.errorKind !== 'non_code_failure'
    || attempt.executionStage !== 'verification') return false;
  return session.database.prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.project_id=t.project_id AND r.id=?
    WHERE t.project_id=? AND t.id=? AND t.feature_id=? AND t.status='pending' AND t.execution_version=?
      AND r.status='paused' AND r.reason='infrastructure_error'
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id
        AND a.id<>? AND (a.execution_version>=? OR a.status IN ('preparing','executing','verifying')))`)
    .get(attempt.runId, attempt.projectId, attempt.taskId, attempt.featureId, attempt.executionVersion,
      attempt.id, attempt.executionVersion) !== undefined;
}
