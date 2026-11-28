import { randomUUID } from 'node:crypto';
import type { AutoPushInput, AutoPushStore, GitPushObservationStore, GitPushObservationReceipt } from '../ports/auto-push.js';
import { StorageError } from '../ports/errors.js';
import { GitCommitProcessError } from '../ports/controlled-git-commit.js';
import { debugEvent } from './execution-debug.js';
import { setTimeout as delay } from 'node:timers/promises';

const RETRY_LIMIT = 5;

/** An acknowledged local commit remains authoritative even if remote delivery fails. */
export async function pushVerifiedCommit(input: AutoPushInput, deps: {
  store: AutoPushStore; observations: GitPushObservationStore; nowMs?: () => number;
}) {
  const now = deps.nowMs ?? Date.now;
  const context = { projectId: input.projectId, runId: input.runId, ...input.taskContext };
  const observe = (receipt: GitPushObservationReceipt) => {
    try { void Promise.resolve(deps.observations.record(receipt)).catch(() => {}); }
    catch { /* Observability cannot change delivery or repeat Git I/O. */ }
  };
  const receipt = (pushAttemptId: string, phase: GitPushObservationReceipt['phase'], outcome: GitPushObservationReceipt['outcome'],
    startedAtUtcMs: number | null, endedAtUtcMs: number | null, errorCode?: string): GitPushObservationReceipt => ({
    schemaVersion: 1, operationId: input.operationId, pushAttemptId, context, commitSha: input.commit,
    phase, outcome, occurredAtUtcMs: now(), startedAtUtcMs, endedAtUtcMs, ...(errorCode ? { errorCode } : {}),
  });
  if (input.policy.auto_push !== true) return;
  debugEvent('git.push.intent', { projectId: input.projectId, runId: input.runId, operationId: input.operationId,
    branch: input.branch, commit: input.commit, gate: 'push' });
  const fail = (reason: string): never => { throw new StorageError('conflict', 'Git.autoPush', 'Automatic push requires reconciliation', { details: { reason } }); };
  if (!input.driver.remoteHead || !input.driver.pushCommit || !input.driver.remoteIdentity) fail('auto_push_driver_not_assembled');
  const remote = input.policy.push_remote ?? 'origin';
  const remoteDigest = await input.driver.remoteIdentity!(remote);
  const read = () => deps.store.read();
  input.assertCurrent();
  const previous = read();
  if (previous) {
    if (previous.projectId !== input.projectId || previous.runId !== input.runId || previous.remote !== remote
      || previous.remoteDigest !== remoteDigest || previous.branch !== input.branch || previous.commit !== input.commit) fail('auto_push_intent_changed');
  } else deps.store.register({ projectId: input.projectId, runId: input.runId, remote, remoteDigest,
    branch: input.branch, commit: input.commit, status: 'pending' });
  if (read()?.status === 'succeeded') return;
  const settle = (status: 'succeeded' | 'unknown') => deps.store.settle(status);
  let unresolved: GitPushObservationReceipt | undefined;
  try { unresolved = deps.observations.unresolved(); } catch { /* auxiliary */ }
  let retryAttempts = 0;
  let firstCauseReason: string | undefined;
  for (;;) {
    let stage = 'remote_before';
    const pushAttemptId = randomUUID();
    let startedAt: number | null = null, endedAt: number | null = null;
    try {
      input.assertCurrent();
      const before = await input.driver.remoteHead!(remote, input.branch);
      debugEvent('git.remote.compare', { runId: input.runId, expected: input.commit, actual: before });
      input.assertCurrent();
      if (before === input.commit) {
        settle('succeeded');
        const recoveredWrite = unresolved?.startedAtUtcMs != null;
        observe(receipt(unresolved?.pushAttemptId ?? pushAttemptId, 'reconciled', recoveredWrite ? 'succeeded' : 'no_change', null, null));
        return;
      }
      stage = 'push';
      // Persist the attempt identity before invoking Git. This is admission, so it has no proven start time.
      observe(receipt(pushAttemptId, 'started', 'reconcile_required', null, null));
      startedAt = now();
      try { await input.driver.pushCommit!(remote, input.branch, input.commit); }
      finally { endedAt = now(); }
      stage = 'remote_after';
      input.assertCurrent();
      const after = await input.driver.remoteHead!(remote, input.branch);
      input.assertCurrent();
      if (after !== input.commit) { settle('unknown'); fail('auto_push_remote_not_confirmed'); }
      settle('succeeded');
      observe(receipt(pushAttemptId, 'finished', 'succeeded', startedAt, endedAt));
      return;
    } catch (error) {
      if (stage === 'push' && !(error instanceof GitCommitProcessError && error.stopConfirmed)) endedAt = null;
      const observedReason = error instanceof GitCommitProcessError ? error.reason
        : error instanceof StorageError ? error.details?.reason : undefined;
      const causeReason = typeof observedReason === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(observedReason)
        ? observedReason : undefined;
      firstCauseReason ??= causeReason ?? 'unknown';
      debugEvent('git.push.failure', { runId: input.runId, operationId: input.operationId, stage, errorCode: gitPushErrorCode(causeReason) }, 'error');
      let reconciliationError: unknown;
      // A lost acknowledgement must not invalidate a verified remote commit. This
      // is one read-only observation, never a retry of the network write.
      if ((stage === 'push' || stage === 'remote_after')
        && error instanceof GitCommitProcessError && error.stopConfirmed) {
        try {
          input.assertCurrent();
          const confirmed = await input.driver.remoteHead!(remote, input.branch);
          input.assertCurrent();
          if (confirmed === input.commit) {
            settle('succeeded');
            observe(receipt(pushAttemptId, 'reconciled', 'succeeded', startedAt, endedAt));
            return;
          }
        } catch (observed) { reconciliationError = observed; debugEvent('git.push.reconcile.failure', { runId: input.runId, stage, errorCode: 'git_push_reconcile_failed' }, 'error'); }
      }
      try { if (read()?.status !== 'succeeded') settle('unknown'); }
      finally {
        // A known stopped rejection is a failed command, while delivery remains unconfirmed.
        const knownFailure = stage === 'push' && error instanceof GitCommitProcessError && error.stopConfirmed
          && ['remote_rejected', 'authentication_failed'].includes(error.reason);
        observe(receipt(pushAttemptId, 'finished', knownFailure ? 'failed' : 'reconcile_required', startedAt, endedAt,
          gitPushErrorCode(causeReason)));
        unresolved = receipt(pushAttemptId, 'finished', 'reconcile_required', startedAt, endedAt);
      }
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
          stage, reason: gitPushErrorCode((error as GitCommitProcessError).reason), attemptsUsed: retryAttempts, retryLimit: RETRY_LIMIT,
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
        firstCauseReason: gitPushErrorCode(firstCauseReason), causeReason: gitPushErrorCode(causeReason), retryAttempts, retryLimit: RETRY_LIMIT,
        retryStoppedBy, remainingBudgetMs: remainingBudgetMs ?? null });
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

/** Finite public vocabulary: Git error text, URLs and arbitrary reason strings are never copied. */
export function gitPushErrorCode(reason: unknown): string {
  return typeof reason === 'string' && ['dns_failed', 'connection_failed', 'server_unavailable', 'timed_out', 'timeout',
    'remote_rejected', 'authentication_failed', 'git_failed', 'stop_unconfirmed', 'git_budget_exhausted',
    'auto_push_remote_not_confirmed'].includes(reason) ? reason : 'git_push_unconfirmed';
}
