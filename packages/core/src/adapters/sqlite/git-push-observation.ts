import { createHash, randomUUID } from 'node:crypto';
import type { SqliteStorageSession } from './session.js';
import type { GitPushObservationReceipt, GitPushObservationStore } from '../../ports/auto-push.js';
import { gitPushObservationId } from '../../ports/auto-push.js';
import { projectGitPushReceipt } from '../../application/git-push-observation.js';

/** Exact operation or unique frozen verification provenance; no newest-Attempt inference. */
export function readGitPushObservationIdentity(session: SqliteStorageSession, projectId: string, operationId: string) {
  const db = session.database;
  const operation = db.prepare('SELECT attempt_id,verification_refs FROM git_operations WHERE project_id=? AND id=?')
    .get(projectId, operationId) as { attempt_id: string | null; verification_refs: string } | undefined;
  let attemptId = operation?.attempt_id;
  if (operation && attemptId === null) {
    // A nullable Feature operation may carry an exact verification provenance anchor.
    // Only one distinct matching Attempt is acceptable; no current/latest lookup.
    const anchors = db.prepare(`SELECT DISTINCT v.attempt_id FROM git_operations g JOIN verification_batches v
      ON v.project_id=g.project_id AND v.run_id=g.run_id AND v.feature_id=g.feature_id
      AND v.execution_version=g.execution_version
      JOIN json_each(g.verification_refs) ref ON json_extract(ref.value,'$.kind')='verification_batch'
        AND json_extract(ref.value,'$.id')=v.id AND json_extract(ref.value,'$.digest')=v.code_digest
      WHERE g.project_id=? AND g.id=? LIMIT 2`).all(projectId, operationId) as { attempt_id: string }[];
    if (anchors.length === 1) attemptId = anchors[0]!.attempt_id;
  }
  if (!attemptId) return undefined;
  return db.prepare(`SELECT g.run_id,g.feature_id,a.id AS attempt_id,g.execution_version,g.actual_commit,r.batch_id,a.task_id
    FROM git_operations g JOIN runs r ON r.project_id=g.project_id AND r.id=g.run_id AND r.feature_id=g.feature_id
    JOIN attempts a ON a.project_id=g.project_id AND a.id=? AND a.run_id=g.run_id AND a.feature_id=g.feature_id
      AND a.execution_version=g.execution_version
    WHERE g.project_id=? AND g.id=? AND g.status IN ('succeeded','no_change')`).get(attemptId, projectId, operationId) as {
    run_id: string; feature_id: string; attempt_id: string; task_id: string; execution_version: number; actual_commit: string; batch_id: string;
  } | undefined;
}

/** Auxiliary receipts share the existing immutable notification journal, never business push state. */
export function createGitPushObservationStore(session: SqliteStorageSession, projectId: string, operationId: string): GitPushObservationStore {
  const db = session.database;
  const identity = () => readGitPushObservationIdentity(session, projectId, operationId);
  return {
    record(value) {
      if (db.inTransaction) throw Error('git_observation_uncommitted');
      session.transactWrite('GitPush.observation', () => {
        const owner = identity();
        if (!owner || value.operationId !== operationId || value.context.projectId !== projectId
          || value.context.runId !== owner.run_id || value.commitSha !== owner.actual_commit) throw Error('git_observation_identity');
        const receipt: GitPushObservationReceipt = { ...value, context: { projectId, runId: owner.run_id,
          featureId: owner.feature_id, attemptId: owner.attempt_id, taskId: owner.task_id, batchId: owner.batch_id,
          executionVersion: owner.execution_version } };
        if (!projectGitPushReceipt(receipt, 'validation')) throw Error('git_observation_invalid');
        if (receipt.outcome === 'succeeded' || receipt.outcome === 'no_change') {
          const push = db.prepare('SELECT status,run_id,commit_sha FROM git_pushes WHERE operation_id=? AND project_id=?')
            .get(`${operationId}:push`, projectId) as { status: string; run_id: string; commit_sha: string } | undefined;
          if (push?.status !== 'succeeded' || push.run_id !== owner.run_id || push.commit_sha !== owner.actual_commit) throw Error('git_push_unconfirmed');
        }
        const body = JSON.stringify(receipt), id = gitPushObservationId(receipt);
        const digest = createHash('sha256').update(body).digest('hex');
        const existing = db.prepare('SELECT request_digest FROM attempt_notifications WHERE attempt_id=? AND notification_id=?')
          .get(owner.attempt_id, id) as { request_digest: string } | undefined;
        if (existing) {
          if (existing.request_digest !== digest) throw Error('git_observation_replay_conflict');
          return;
        }
        db.prepare('INSERT INTO attempt_notifications (id,project_id,attempt_id,notification_id,request_digest,receipt) VALUES (?,?,?,?,?,?)')
          .run(randomUUID(), projectId, owner.attempt_id, id, digest, body);
      });
    },
    unresolved() {
      const owner = identity();
      if (!owner) return undefined;
      const rows = db.prepare(`SELECT receipt,request_digest FROM attempt_notifications
        WHERE project_id=? AND attempt_id=? AND notification_id LIKE 'git-push-observation:%'
        AND json_extract(receipt,'$.operationId')=? ORDER BY rowid DESC LIMIT 64`)
        .all(projectId, owner.attempt_id, operationId) as { receipt: string; request_digest: string }[];
      const settled = new Set<string>();
      for (const row of rows) {
        if (Buffer.byteLength(row.receipt) > 8192 || createHash('sha256').update(row.receipt).digest('hex') !== row.request_digest) throw Error('git_observation_invalid');
        const receipt = JSON.parse(row.receipt) as GitPushObservationReceipt;
        if (!projectGitPushReceipt(receipt, 'validation')) throw Error('git_observation_invalid');
        if (receipt.outcome === 'succeeded' || receipt.outcome === 'no_change') settled.add(receipt.pushAttemptId);
        if (!settled.has(receipt.pushAttemptId) && receipt.context.runId === owner.run_id && receipt.commitSha === owner.actual_commit) return receipt;
      }
      return undefined;
    },
  };
}
