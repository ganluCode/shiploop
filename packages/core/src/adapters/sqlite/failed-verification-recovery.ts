import type { AttemptRecord } from '../../ports/attempt-store.js';
import type { SqliteStorageSession } from './session.js';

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
