import type { SqliteStorageSession } from './session.js';

/** Find the original verifier identity and frozen check policy. */
export function readPendingTaskVerification(session: SqliteStorageSession, projectId: string, runId: string, revision?: number) {
  return session.database.prepare(`SELECT a.id,b.id AS batchId FROM attempts a
    JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
    JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
    JOIN execution_batches p ON p.project_id=r.project_id AND p.id=r.batch_id
    JOIN sessions s ON s.project_id=a.project_id AND s.id=a.session_id AND s.attempt_id=a.id
    LEFT JOIN verification_batches b ON b.project_id=a.project_id AND b.attempt_id=a.id
      AND b.run_id=a.run_id AND b.task_id=a.task_id AND b.execution_version=a.execution_version
    WHERE a.project_id=? AND a.run_id=? AND (? IS NULL OR r.revision=?)
      AND r.status='paused' AND r.pause_requested_at IS NULL
      AND p.status IN ('queued','running') AND p.pause_requested_at IS NULL
      AND a.execution_stage='verification' AND a.exit_code=0 AND a.diagnostic_ref IS NOT NULL
      AND ((r.reason IN ('design_read_evidence_missing','design_review_evidence_missing')
          AND a.status='verifying' AND a.code_ref IS NULL AND t.status='running'
          AND (b.id IS NULL OR b.operation='TaskVerification.recovery'))
        OR (b.id IS NOT NULL AND r.reason IN ('task_verification_failed','verification_infrastructure_error') AND a.status='verifying' AND a.code_ref IS NULL AND t.status='running')
        OR (r.reason IN ('infrastructure_error','verification_infrastructure_error') AND a.status='failed' AND a.error_kind='non_code_failure'
          AND a.code_ref IS NOT NULL AND t.status='pending'
          AND (b.operation<>'TaskVerification.settledRecovery' OR b.status IN ('inconclusive','error'))
          AND EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=a.project_id AND l.owner_id=a.id)))
      AND t.manual_block=0 AND t.execution_version=a.execution_version
      AND s.status='stopped' AND s.result_ref=a.diagnostic_ref
      AND NOT EXISTS (SELECT 1 FROM attempts n WHERE n.project_id=a.project_id AND n.feature_id=a.feature_id
        AND n.id<>a.id AND (n.status IN ('preparing','executing','verifying')
          OR (n.task_id=a.task_id AND n.execution_version>=a.execution_version)))
      AND NOT EXISTS (SELECT 1 FROM git_operations g WHERE g.project_id=a.project_id
        AND (g.attempt_id=a.id OR (g.feature_id=a.feature_id AND g.status NOT IN ('succeeded','no_change','failed','cancelled'))))
    ORDER BY b.created_at DESC,b.id DESC LIMIT 1`).get(projectId, runId, revision ?? null, revision ?? null) as
      { id: string; batchId: string | null } | undefined;
}
