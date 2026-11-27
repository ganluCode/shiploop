import { StorageError } from '../../ports/errors.js';
import type { SqliteStorageSession } from './session.js';
import type { GitCommitDriverSession } from '../../ports/controlled-git-commit.js';
import { GitCommitProcessError } from '../../ports/controlled-git-commit.js';
import type { DeliveryPolicySection } from '../../ports/delivery-policy.js';
import { debugEvent, debugSpan } from '../../application/execution-debug.js';
import { setTimeout as delay } from 'node:timers/promises';

const RETRY_LIMIT = 5;

/** An acknowledged local commit remains authoritative even if remote delivery fails. */
export async function autoPushVerifiedCommit(input: {
  session: SqliteStorageSession; projectId: string; runId: string; operationId: string;
  boundary: 'task' | 'feature'; branch: string; commit: string;
  taskContext?: { batchId: string; attemptId: string; taskId: string };
  policy: DeliveryPolicySection; driver: GitCommitDriverSession; assertCurrent(): void;
}) {
  if (input.policy.auto_push !== true) return;
  debugEvent('git.push.intent', { projectId: input.projectId, runId: input.runId, operationId: input.operationId,
    branch: input.branch, commit: input.commit, gate: 'push' });
  const fail = (reason: string): never => { throw new StorageError('conflict', 'Git.autoPush', 'Automatic push requires reconciliation', { details: { reason } }); };
  if (!input.driver.remoteHead || !input.driver.pushCommit || !input.driver.remoteIdentity) fail('auto_push_driver_not_assembled');
  const remote = input.policy.push_remote ?? 'origin';
  const remoteDigest = await input.driver.remoteIdentity!(remote);
  const id = `${input.operationId}:push`;
  const read = () => input.session.database.prepare('SELECT * FROM git_pushes WHERE operation_id=?').get(id) as
    { project_id: string; run_id: string; remote: string; remote_digest: string; branch: string; commit_sha: string; status: string } | undefined;
  input.assertCurrent();
  input.session.transactWrite('Git.autoPush.intent', () => {
    const previous = read();
    if (previous) {
      if (previous.project_id !== input.projectId || previous.run_id !== input.runId || previous.remote !== remote
        || previous.remote_digest !== remoteDigest || previous.branch !== input.branch || previous.commit_sha !== input.commit) fail('auto_push_intent_changed');
      return;
    }
    input.session.database.prepare(`INSERT INTO git_pushes
      (operation_id,project_id,run_id,boundary,remote,remote_digest,branch,commit_sha,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`).run(id, input.projectId, input.runId, input.boundary, remote, remoteDigest, input.branch, input.commit, Date.now(), Date.now());
  });
  if (read()?.status === 'succeeded') return;
  const settle = (status: string) => input.session.transactWrite('Git.autoPush.settle', () => {
    input.session.database.prepare('UPDATE git_pushes SET status=?,updated_at=? WHERE operation_id=?').run(status, Date.now(), id);
    debugEvent('git.push.settle', { runId: input.runId, operationId: input.operationId, status, commit: input.commit });
  });
  let retryAttempts = 0;
  let firstCauseReason: string | undefined;
  for (;;) {
    let stage = 'remote_before';
    try {
      input.assertCurrent();
      const before = await debugSpan('git.remote.before', () => input.driver.remoteHead!(remote, input.branch), { branch: input.branch });
      debugEvent('git.remote.compare', { runId: input.runId, expected: input.commit, actual: before });
      input.assertCurrent();
      if (before === input.commit) { settle('succeeded'); return; }
      stage = 'push';
      await input.driver.pushCommit!(remote, input.branch, input.commit);
      stage = 'remote_after';
      input.assertCurrent();
      const after = await input.driver.remoteHead!(remote, input.branch);
      input.assertCurrent();
      if (after !== input.commit) { settle('unknown'); fail('auto_push_remote_not_confirmed'); }
      settle('succeeded');
      return;
    } catch (error) {
      const observedReason = error instanceof GitCommitProcessError ? error.reason
        : error instanceof StorageError ? error.details?.reason : undefined;
      const causeReason = typeof observedReason === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(observedReason)
        ? observedReason : undefined;
      firstCauseReason ??= causeReason ?? 'unknown';
      debugEvent('git.push.failure', { runId: input.runId, operationId: input.operationId, stage }, 'error', error);
      let reconciliationError: unknown;
      // A lost acknowledgement must not invalidate a verified remote commit. This
      // is one read-only observation, never a retry of the network write.
      if ((stage === 'push' || stage === 'remote_after')
        && error instanceof GitCommitProcessError && error.stopConfirmed) {
        try {
          input.assertCurrent();
          const confirmed = await input.driver.remoteHead!(remote, input.branch);
          input.assertCurrent();
          if (confirmed === input.commit) { settle('succeeded'); return; }
        } catch (observed) { reconciliationError = observed; debugEvent('git.push.reconcile.failure', { runId: input.runId, stage }, 'error', observed); }
      }
      if (read()?.status !== 'succeeded') settle('unknown');
      const transient = (value: unknown) => value instanceof GitCommitProcessError && value.stopConfirmed
        && ['dns_failed', 'connection_failed', 'server_unavailable', 'timed_out'].includes(value.reason);
      const remainingBudgetMs = input.driver.remainingBudgetMs?.();
      const nextWaitMs = 1000 * 2 ** retryAttempts;
      const retryBudgetAvailable = remainingBudgetMs === undefined || remainingBudgetMs > nextWaitMs;
      // Once Git acknowledges the write, recovery may confirm it but must not
      // send another push from this invocation after a failed readback.
      if (stage !== 'remote_after' && transient(error) && (reconciliationError === undefined || transient(reconciliationError)) && retryAttempts < RETRY_LIMIT && retryBudgetAvailable) {
        input.assertCurrent();
        const delayMs = 1000 * 2 ** retryAttempts++;
        debugEvent('git.push.retry', { runId: input.runId, operationId: input.operationId,
          stage, reason: (error as GitCommitProcessError).reason, attemptsUsed: retryAttempts, retryLimit: RETRY_LIMIT,
          waitMs: delayMs, remainingBudgetMs: remainingBudgetMs ?? null });
        if (input.driver.waitForRetry) await input.driver.waitForRetry(delayMs);
        else await delay(delayMs);
        input.assertCurrent();
        // Every retry starts with a fresh remote observation; an acknowledged SHA
        // finishes delivery without another write, and push remains non-forcing.
        continue;
      }
      const retryStoppedBy = !retryBudgetAvailable ? 'git_budget_exhausted'
        : transient(error) && retryAttempts >= RETRY_LIMIT ? 'retry_limit_exhausted' : 'not_retryable';
      debugEvent('git.push.paused', { runId: input.runId, operationId: input.operationId, stage,
        projectId: input.projectId, ...input.taskContext,
        firstCauseReason, causeReason, retryAttempts, retryLimit: RETRY_LIMIT, retryStoppedBy, remainingBudgetMs: remainingBudgetMs ?? null });
      throw new StorageError('conflict', 'Git.autoPush', 'Automatic push requires reconciliation', { details: {
        reason: 'auto_push_failed_or_unknown', stage,
        firstCauseReason, retryAttempts,
        retryLimit: RETRY_LIMIT, retryStoppedBy,
        ...(remainingBudgetMs === undefined ? {} : { remainingBudgetMs }),
        ...(causeReason === undefined ? {} : { causeReason }),
        ...(error instanceof GitCommitProcessError ? {
          stopConfirmed: error.stopConfirmed && !(reconciliationError instanceof GitCommitProcessError && !reconciliationError.stopConfirmed),
          exitCode: error.exitCode,
        } : {}),
      } });
    }
  }
}
