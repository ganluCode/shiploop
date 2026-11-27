import type { SqliteStorageSession } from './session.js';

/** Eligibility only: no stop proof, release, success or network authority is granted here. */
export function readPendingTaskPush(session: SqliteStorageSession, projectId: string, attemptId: string) {
  return session.database.prepare<[string, string], { operationId: string; verificationBatchId: string }>(`SELECT
    g.id AS operationId, b.id AS verificationBatchId FROM attempts a
    JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
    JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
    JOIN sessions s ON s.project_id=a.project_id AND s.attempt_id=a.id
    JOIN git_operations g ON g.project_id=a.project_id AND g.attempt_id=a.id AND g.run_id=a.run_id
      AND g.operation_type='task_commit' AND g.status IN ('succeeded','no_change')
      AND g.execution_version=a.execution_version AND g.owner_id=a.owner_id AND g.host_instance_id=a.host_instance_id
    JOIN verification_batches b ON b.project_id=a.project_id AND b.attempt_id=a.id
      AND b.run_id=a.run_id AND b.task_id=a.task_id AND b.execution_version=a.execution_version
      AND b.code_digest=g.code_digest AND b.status='passed'
    JOIN git_pushes p ON p.operation_id=g.id||':push' AND p.project_id=a.project_id
      AND p.run_id=a.run_id AND p.commit_sha=g.actual_commit AND p.boundary='task'
    WHERE a.project_id=? AND a.id=? AND a.status='verifying' AND a.execution_stage='verification'
      AND a.code_ref IS NOT NULL AND a.diagnostic_ref IS NOT NULL AND a.exit_code=0
      AND t.status='running' AND t.execution_version=a.execution_version
      AND r.status='paused' AND r.reason GLOB 'auto_push_*' AND r.pause_requested_at IS NULL
      AND s.status='stopped' AND s.recording_watermark IS NOT NULL
      AND (s.recording_gaps IS NULL OR s.recording_gaps='[]')
      AND g.actual_commit IS NOT NULL AND g.actual_tree=g.candidate_tree
      AND EXISTS (SELECT 1 FROM json_each(g.verification_refs) ref WHERE json_extract(ref.value,'$.kind')='verification_batch'
        AND json_extract(ref.value,'$.id')=b.id AND json_extract(ref.value,'$.digest')=b.code_digest)
      AND NOT EXISTS (SELECT 1 FROM attempts n WHERE n.project_id=a.project_id AND n.task_id=a.task_id AND n.id<>a.id
        AND (n.execution_version>=a.execution_version OR n.status IN ('preparing','executing','verifying')))
      AND NOT EXISTS (SELECT 1 FROM attempts n WHERE n.project_id=a.project_id AND n.feature_id=a.feature_id
        AND n.id<>a.id AND n.status IN ('preparing','executing','verifying'))
    LIMIT 1`).get(projectId, attemptId);
}
