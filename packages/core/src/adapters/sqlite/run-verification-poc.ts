import { adaptTransitionFacts, type PauseFactReader } from '../../ports/run-verification-poc/fact-adapter.js';
import { StorageError } from '../../ports/errors.js';
import type { RunRecord } from '../../ports/execution-store.js';
import { createSqliteAttemptAccess } from './attempt-store.js';
import { verificationBatchRecordFromRow, type VerificationBatchRow } from './verification-store.js';
import type { SqliteStorageSession } from './session.js';

/** No transaction ownership, persisted model, or writes. Bounded identities only. */
export function createSqlitePauseFactReader(session: SqliteStorageSession,
  getRun: (projectId: string, runId: string) => RunRecord): PauseFactReader {
  const attempts = createSqliteAttemptAccess(session);
  return { read(projectId, runId) {
    if (!session.database.inTransaction) throw new TypeError('Model facts require the owning transaction');
    const run = getRun(projectId, runId);
    const active = session.database.prepare<[string, string], { id: string }>(
      `SELECT id FROM attempts WHERE project_id=? AND run_id=? AND status IN ('preparing','executing','verifying') ORDER BY id LIMIT 2`,
    ).all(projectId, runId);
    if (active.length > 1) throw new StorageError('conflict', 'execution.model', 'Ambiguous active Attempt', { details: { reason: 'model_facts_conflict' } });
    const attempt = active[0] ? attempts.getAttempt(projectId, active[0].id) : null;
    const verification = attempt ? session.database.prepare<[string, string], VerificationBatchRow>(
      'SELECT * FROM verification_batches WHERE project_id=? AND attempt_id=? ORDER BY created_at DESC, id DESC LIMIT 1',
    ).get(projectId, attempt.id) : undefined;
    return adaptTransitionFacts(run, attempt, verification ? verificationBatchRecordFromRow(verification) : null);
  } };
}
