import { isUuidV4 } from '../ports/commands.js';
import type { GitPushObservationReceipt } from '../ports/auto-push.js';
import { projectRunObservation } from './run-observation.js';
import { gitPushErrorCode } from './auto-push.js';
import type { RunObservationEvent } from '../ports/run-observation.js';

/** Source identity includes each actual attempt, independent of read time, status enrichment or logger. */
export function projectGitPushReceipt(receipt: GitPushObservationReceipt, streamId: string): RunObservationEvent | undefined {
  try {
    const time = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
    if (receipt.schemaVersion !== 1 || !isUuidV4(receipt.pushAttemptId)
      || !['started', 'finished', 'reconciled'].includes(receipt.phase)
      || !['succeeded', 'no_change', 'failed', 'reconcile_required'].includes(receipt.outcome)
      || !time(receipt.occurredAtUtcMs) || !receipt.context.projectId || !receipt.context.runId
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.commitSha)
      || receipt.startedAtUtcMs !== null && !time(receipt.startedAtUtcMs)
      || receipt.endedAtUtcMs !== null && !time(receipt.endedAtUtcMs)
      || receipt.phase === 'started' && (receipt.outcome !== 'reconcile_required' || receipt.endedAtUtcMs !== null)
      || receipt.outcome === 'no_change' && receipt.startedAtUtcMs !== null) return undefined;
    const status = receipt.outcome === 'succeeded' || receipt.outcome === 'no_change' ? 'succeeded'
      : receipt.outcome === 'failed' ? 'failed' : 'pending_reconciliation';
    const duration = receipt.startedAtUtcMs !== null && receipt.endedAtUtcMs !== null
      && receipt.endedAtUtcMs >= receipt.startedAtUtcMs ? receipt.endedAtUtcMs - receipt.startedAtUtcMs : undefined;
    const result = projectRunObservation({ ...receipt.context, schemaVersion: 1, node: 'git.push.completed', status,
      source: { kind: 'git_operation', streamId, operationId: `${receipt.operationId}:push:${receipt.pushAttemptId}`,
        sequence: receipt.phase === 'started' ? 1 : receipt.phase === 'finished' ? 2 : 3 },
      occurredAt: new Date(receipt.occurredAtUtcMs).toISOString(), deliveryOutcome: receipt.outcome, commitSha: receipt.commitSha,
      ...(duration === undefined ? {} : { durationMs: duration }),
      ...(receipt.errorCode ? { errorCode: gitPushErrorCode(receipt.errorCode) } : {}),
      nextAction: status === 'succeeded' ? 'none' : status === 'failed' ? 'inspect_delivery' : 'reconcile' });
    return result.ok ? result.event : undefined;
  } catch { return undefined; }
}
