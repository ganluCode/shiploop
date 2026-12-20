import type { SqliteStorageSession } from './session.js';

/** Eligibility only; the caller must independently verify stop, code and approval. */
export function readPendingTaskCommit(session: SqliteStorageSession, projectId: string, runId: string, revision?: number) {
  return session.database.prepare(`SELECT a.id,b.id AS batchId FROM attempts a
    JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
    JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
    JOIN execution_batches parent ON parent.project_id=r.project_id AND parent.id=r.batch_id
    JOIN sessions s ON s.project_id=a.project_id AND s.id=a.session_id AND s.attempt_id=a.id
    JOIN verification_batches b ON b.project_id=a.project_id AND b.attempt_id=a.id
      AND b.run_id=a.run_id AND b.task_id=a.task_id AND b.execution_version=a.execution_version
    WHERE a.project_id=? AND a.run_id=? AND (? IS NULL OR r.revision=?) AND r.status='paused'
      AND (r.reason GLOB 'task_commit_*' OR (r.reason IN ('task_verification_failed','verification_infrastructure_error') AND EXISTS (
        SELECT 1 FROM git_operations g WHERE g.project_id=a.project_id AND g.attempt_id=a.id
          AND g.run_id=a.run_id AND g.execution_version=a.execution_version
          AND g.operation_type='task_commit' AND g.status='pending')))
      AND r.pause_requested_at IS NULL
      AND parent.status IN ('queued','running','paused') AND parent.pause_requested_at IS NULL
      AND a.status='verifying' AND a.execution_stage='verification' AND a.exit_code=0
      AND a.diagnostic_ref IS NOT NULL AND a.code_ref IS NOT NULL
      AND t.status='running' AND t.manual_block=0 AND t.execution_version=a.execution_version
      AND s.status='stopped' AND b.status='passed'
      AND NOT EXISTS (SELECT 1 FROM attempts n WHERE n.project_id=a.project_id AND n.feature_id=a.feature_id
        AND n.id<>a.id AND (n.status IN ('preparing','executing','verifying')
          OR (n.task_id=a.task_id AND n.execution_version>=a.execution_version)))
      AND NOT EXISTS (SELECT 1 FROM git_operations g WHERE g.project_id=a.project_id
        AND (g.attempt_id=a.id OR (g.feature_id=a.feature_id AND g.status NOT IN ('succeeded','no_change','failed','cancelled')))
        AND NOT (g.attempt_id IS a.id AND g.run_id=a.run_id AND g.execution_version=a.execution_version
          AND g.operation_type='task_commit' AND (g.status='pending' OR
            (g.status='failed' AND g.reason_code='git_commit_failed' AND g.actual_commit=g.expected_head))))
    ORDER BY b.created_at DESC,b.id DESC LIMIT 1`).get(projectId, runId, revision ?? null, revision ?? null) as
      { id: string; batchId: string } | undefined;
}
