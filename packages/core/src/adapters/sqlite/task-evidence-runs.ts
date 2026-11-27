import type { SqliteStorageSession } from './session.js';
import type { FeatureCloseoutKey } from '../../ports/feature-closeout.js';
import { StorageError } from '../../ports/errors.js';
import { TASK_TERMINAL_EVENT_TYPE } from '../../ports/execution-store.js';

/** Correlated predicate for a terminal Attempt with a later verified Task result. */
export const recoveredTaskEvidence = `(a.status='failed' AND a.execution_stage='verification' AND a.error_kind='non_code_failure'
  AND EXISTS (SELECT 1 FROM state_events e JOIN verification_batches b
    ON b.id=json_extract(e.payload,'$.resultRef') AND b.project_id=a.project_id
    WHERE e.project_id=a.project_id AND e.aggregate_type='task' AND e.aggregate_id=a.task_id
      AND e.event_type='${TASK_TERMINAL_EVENT_TYPE}' AND json_extract(e.payload,'$.status')='passed'
      AND json_extract(e.payload,'$.attemptId')=a.id AND json_extract(e.payload,'$.runId')=a.run_id
      AND b.attempt_id=a.id AND b.run_id=a.run_id AND b.task_id=a.task_id
      AND b.execution_version=a.execution_version AND b.operation='TaskVerification.settledRecovery' AND b.status='passed'))`;

/** Task results belong to the approved work, while their original Run remains immutable provenance. */
export function readTaskEvidenceRunIds(session: SqliteStorageSession, key: Pick<FeatureCloseoutKey,'projectId'|'featureId'|'runId'>): Set<string> {
  const db=session.database;
  const fail=(reason:string):never=>{throw new StorageError('conflict','TaskEvidence.runs',reason,{details:{reason}});};
  const current=db.prepare(`SELECT r.project_id,r.feature_id,r.purpose,f.plan_digest FROM runs r
    JOIN features f ON f.id=r.feature_id AND f.project_id=r.project_id WHERE r.id=?`).get(key.runId) as {
      project_id:string;feature_id:string;purpose:string;plan_digest:string|null;
    }|undefined;
  if(!current||current.project_id!==key.projectId||current.feature_id!==key.featureId||current.purpose!=='execute'||!current.plan_digest) return fail('evidence_control_scope_invalid');
  const rows=db.prepare(`SELECT t.id,t.status,t.manual_block,a.id attempt_id,a.input_snapshot,a.run_id,
    r.project_id,r.feature_id,r.purpose,r.status run_status,s.status session_status
    FROM tasks t LEFT JOIN attempts a ON a.project_id=t.project_id AND a.task_id=t.id
      AND a.execution_version=t.execution_version AND (a.status='succeeded' OR ${recoveredTaskEvidence})
    LEFT JOIN runs r ON r.id=a.run_id AND r.project_id=a.project_id
    LEFT JOIN sessions s ON s.id=a.session_id AND s.project_id=a.project_id AND s.attempt_id=a.id
    WHERE t.project_id=? AND t.feature_id=? AND t.kind='coding' ORDER BY t.id LIMIT 101`)
    .all(key.projectId,key.featureId) as {id:string;status:string;manual_block:number;attempt_id:string|null;input_snapshot:string;
      run_id:string;project_id:string;feature_id:string;purpose:string;run_status:string;session_status:string}[];
  if(rows.length===0||rows.length>100||new Set(rows.map(row=>row.id)).size!==rows.length) return fail('task_evidence_set_invalid');
  const ids=new Set([key.runId]);
  for(const row of rows){
    if(row.status!=='passed'||row.manual_block||!row.attempt_id||row.session_status!=='stopped') return fail('task_evidence_not_stopped');
    if(row.project_id!==key.projectId||row.feature_id!==key.featureId||row.purpose!=='execute') return fail('task_evidence_scope_invalid');
    if(row.run_id!==key.runId&&!['failed','cancelled','succeeded'].includes(row.run_status)) return fail('task_evidence_source_run_active');
    const snapshot=JSON.parse(row.input_snapshot);
    if(snapshot.projectId!==key.projectId||snapshot.featureId!==key.featureId||snapshot.taskId!==row.id
      ||snapshot.approval?.planDigest!==current.plan_digest) return fail('task_evidence_plan_changed');
    ids.add(row.run_id);
  }
  return ids;
}
