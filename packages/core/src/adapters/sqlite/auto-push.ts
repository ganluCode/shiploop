import { StorageError } from '../../ports/errors.js';
import type { SqliteStorageSession } from './session.js';
import { pushVerifiedCommit } from '../../application/auto-push.js';
import type { AutoPushInput, AutoPushRecord } from '../../ports/auto-push.js';
import { createGitPushObservationStore } from './git-push-observation.js';

/** Existing durable push protocol; observation writes are isolated in a separate auxiliary transaction. */
export async function autoPushVerifiedCommit(input: AutoPushInput & { session: SqliteStorageSession }) {
  const { session } = input, db = session.database;
  const id = `${input.operationId}:push`;
  return pushVerifiedCommit(input, {
    observations: createGitPushObservationStore(session, input.projectId, input.operationId),
    store: {
      read() {
        const row = db.prepare('SELECT * FROM git_pushes WHERE operation_id=?').get(id) as {
          project_id: string; run_id: string; remote: string; remote_digest: string; branch: string; commit_sha: string; status: string;
        } | undefined;
        return row && { projectId: row.project_id, runId: row.run_id, remote: row.remote, remoteDigest: row.remote_digest,
          branch: row.branch, commit: row.commit_sha, status: row.status };
      },
      register(record: AutoPushRecord) {
        session.transactWrite('Git.autoPush.intent', () => {
          const previous = db.prepare('SELECT * FROM git_pushes WHERE operation_id=?').get(id) as {
            project_id: string; run_id: string; remote: string; remote_digest: string; branch: string; commit_sha: string;
          } | undefined;
          if (previous) {
            if (previous.project_id !== record.projectId || previous.run_id !== record.runId || previous.remote !== record.remote
              || previous.remote_digest !== record.remoteDigest || previous.branch !== record.branch || previous.commit_sha !== record.commit) {
              throw new StorageError('conflict', 'Git.autoPush', 'Automatic push requires reconciliation', { details: { reason: 'auto_push_intent_changed' } });
            }
            return;
          }
          db.prepare(`INSERT INTO git_pushes
            (operation_id,project_id,run_id,boundary,remote,remote_digest,branch,commit_sha,status,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`).run(id, record.projectId, record.runId, input.boundary, record.remote,
            record.remoteDigest, record.branch, record.commit, Date.now(), Date.now());
        });
      },
      settle(status) {
        session.transactWrite('Git.autoPush.settle', () => {
          db.prepare('UPDATE git_pushes SET status=?,updated_at=? WHERE operation_id=?').run(status, Date.now(), id);
        });
      },
    },
  });
}
