import type { SqliteStorageSession } from './session.js';
import type { RunObservationSnapshot } from '../../application/run-observation-summary.js';

/** Read-only diagnostic snapshot; no lease, queue or business state is changed. */
export function readRunObservationSnapshot(session: SqliteStorageSession, runId: string): { batchId: string; snapshot: RunObservationSnapshot } | undefined {
  const db = session.database;
  const run = db.prepare('SELECT project_id,feature_id,batch_id,status,reason FROM runs WHERE id=?').get(runId) as
    { project_id: string; feature_id: string; batch_id: string; status: string; reason: string | null } | undefined;
  if (!run) return;
  const tasks = db.prepare(`SELECT t.id,t.status,
    (SELECT a.id FROM attempts a WHERE a.project_id=t.project_id AND a.task_id=t.id AND a.run_id=? ORDER BY a.number DESC LIMIT 1) attempt_id
    FROM tasks t WHERE t.project_id=? AND t.feature_id=? ORDER BY t.id LIMIT 129`)
    .all(runId, run.project_id, run.feature_id) as { id: string; status: string; attempt_id: string | null }[];
  const edges = db.prepare('SELECT task_id,depends_on_id FROM task_dependencies WHERE project_id=? AND feature_id=? ORDER BY task_id,depends_on_id LIMIT 513')
    .all(run.project_id, run.feature_id) as { task_id: string; depends_on_id: string }[];
  return { batchId: run.batch_id, snapshot: { projectId: run.project_id, featureId: run.feature_id,
    gaps: ['task_snapshot_feature_scope', 'business_snapshot_not_atomic', ...(tasks.length > 128 ? ['task_snapshot_truncated'] : []), ...(edges.length > 512 ? ['dependency_snapshot_truncated'] : [])],
    status: run.status === 'paused' && (run.reason === 'approval' || run.reason?.startsWith('approval_')) ? 'waiting_human' : run.status,
    tasks: tasks.slice(0, 128).map(task => ({ taskId: task.id, status: task.status, ...(task.attempt_id ? { attemptId: task.attempt_id } : {}),
      dependsOn: edges.slice(0, 512).filter(edge => edge.task_id === task.id).map(edge => edge.depends_on_id) })),
  } };
}
