import type { SqliteStorageSession } from './session.js';
import { reworkFailureFingerprint } from '../../application/rework-progress.js';
import { verificationBatchRecordFromRow, checkResultRecordFromRow, VERIFICATION_BATCH_COLUMNS, CHECK_RESULT_COLUMNS } from './verification-store.js';
import type { VerificationBatchRow, CheckResultRow } from './verification-store.js';
/** Called only inside the fenced verification settlement transaction. No side effects. */
export function unchangedFailedRework(session: SqliteStorageSession, projectId: string, taskId: string,
  attemptId: string, batchId: string): boolean {
  const db = session.database;
  const row = db.prepare<[string,string], VerificationBatchRow>(`SELECT ${VERIFICATION_BATCH_COLUMNS} FROM verification_batches WHERE project_id=? AND id=?`).get(projectId,batchId);
  if (!row) return false;
  const previous = db.prepare<[string,string,string,number], VerificationBatchRow>(`SELECT ${VERIFICATION_BATCH_COLUMNS.split(',').map(c=>'b.'+c.trim()).join(',')}
    FROM verification_batches b JOIN attempts a ON a.id=b.attempt_id AND a.project_id=b.project_id
    WHERE b.project_id=? AND b.task_id=? AND b.attempt_id<>? AND b.execution_version<?
      AND a.status='failed' AND a.error_kind='code_failure' AND b.status='failed'
    ORDER BY b.execution_version DESC,b.rowid DESC LIMIT 1`).get(projectId,taskId,attemptId,row.execution_version);
  if (!previous) return false;
  const fingerprint = (raw: VerificationBatchRow) => {
    const batch = verificationBatchRecordFromRow(raw);
    const checks = db.prepare<[string], CheckResultRow>(`SELECT ${CHECK_RESULT_COLUMNS} FROM check_results WHERE batch_id=?`).all(batch.id).map(checkResultRecordFromRow);
    return reworkFailureFingerprint({ codeDigest: batch.codeDigest, policyDigest: batch.policyDigest,
      environment: batch.environmentSummary, checks });
  };
  const current = fingerprint(row);
  return current !== null && current === fingerprint(previous);
}
