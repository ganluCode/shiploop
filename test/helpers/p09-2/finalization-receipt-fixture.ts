import { createHash } from 'node:crypto';
import type { SqliteStorageSession } from '../../../packages/core/src/adapters/sqlite/session.ts';
import type { FinalizationCompletionResult } from '../../../packages/core/src/ports/finalization-completion.ts';

/** Narrow journal/database substitute for association failures; actual SQLite is a Phase check. */
export function finalizationReceiptFixture() {
  const planDigest = 'a'.repeat(64);
  const control = { id: 'control-run', project_id: 'project', feature_id: 'feature', batch_id: 'batch', revision: 2, status: 'succeeded',
    input_snapshot: JSON.stringify({ finalization: { kind: 'finalization-only', historicalRunId: 'historical-run', historicalBatchId: 'batch',
      planDigest, retainedTaskIds: ['task'] } }) };
  const anchor = { id: 'historical-attempt', project_id: 'project', run_id: 'historical-run', feature_id: 'feature', task_id: 'task',
    execution_version: 2, input_snapshot: JSON.stringify({ approval: { planDigest } }) };
  const historical = { id: 'historical-run', feature_id: 'feature', batch_id: 'batch', status: 'failed' };
  const batch = { id: 'feature-verification', run_id: 'historical-run', feature_id: 'feature', task_id: 'task', attempt_id: 'historical-attempt',
    execution_version: 2, operation: 'FeatureVerification.full', status: 'passed', code_digest: 'd'.repeat(64),
    environment_summary: JSON.stringify({ verificationControlRunId: 'control-run' }) };
  const git = { id: 'git-operation', run_id: 'historical-run', feature_id: 'feature', operation_type: 'feature_final_commit',
    execution_version: 2, status: 'succeeded', verification_refs: JSON.stringify([{ kind: 'verification_batch', id: batch.id, digest: batch.code_digest }]) };
  const event = { id: 'event', sequence: 9, occurred_at: 1500, event_type: 'feature.finalized',
    payload: JSON.stringify({ schemaVersion: 1, runId: 'control-run', batchId: 'batch', outcome: 'completed', deliveryStatus: 'succeeded', operationId: git.id }) };
  type JournalRow = { project_id: string; attempt_id: string; notification_id: string; request_digest: string; receipt: string };
  const journal: JournalRow[] = [];
  let eventAvailable = true;
  const database = { inTransaction: false, prepare(sql: string) { return {
    get(...args: unknown[]) {
      if (sql.includes('FROM runs')) {
        const id = args[1];
        if (sql.includes('SELECT feature_id,batch_id,status')) return id === historical.id ? historical : undefined;
        return id === control.id ? control : undefined;
      }
      if (sql.includes('FROM attempts')) return args[1] === anchor.id ? anchor : undefined;
      if (sql.includes('FROM attempt_notifications')) return sql.includes('json_extract')
        ? journal.find(row => row.project_id === args[0] && JSON.parse(row.receipt).runId === args[1] && JSON.parse(row.receipt).runRevision === args[2])
        : journal.find(row => row.project_id === args[0] && row.notification_id === args[1]);
      if (sql.includes('FROM state_events')) return eventAvailable && (sql.includes('AND id=?') ? args[1] === event.id : args[2] === control.id) ? event : undefined;
      if (sql.includes('FROM git_operations')) return args[1] === git.id ? git : undefined;
      if (sql.includes('FROM verification_batches')) return args[1] === batch.id ? batch : undefined;
      throw Error(`unexpected query: ${sql}`);
    },
    run(...args: unknown[]) {
      if (!sql.startsWith('INSERT INTO attempt_notifications')) throw Error('unexpected write');
      journal.push({ project_id: args[1] as string, attempt_id: args[2] as string, notification_id: args[3] as string,
        request_digest: args[4] as string, receipt: args[5] as string });
    },
  }; } };
  const session = { database, transactWrite: (_name: string, callback: () => unknown) => callback() } as unknown as SqliteStorageSession;
  const result: FinalizationCompletionResult = { schemaVersion: 1, status: 'completed', projectId: 'project', featureId: 'feature', runId: 'control-run',
    batchId: 'batch', reason: 'feature_finalized', runStatus: 'succeeded', featureStatus: 'completed', deliveryStatus: 'succeeded', missingSteps: [],
    approval: { required: true, valid: true, approvalItemId: 'approval', reason: null },
    commit: { required: true, operationId: git.id, status: 'succeeded', deliveryStatus: 'succeeded', reused: false, reason: null }, runtimeStarts: 0, newAttempts: 0 };
  return { session, result, control, anchor, historical, batch, git, event, journal,
    withoutEvent() { eventAvailable = false; },
    tamperRow(change: Record<string, unknown>) {
      const row = journal[0]!;
      row.receipt = JSON.stringify({ ...JSON.parse(row.receipt), ...change });
      row.request_digest = createHash('sha256').update(row.receipt).digest('hex');
    } };
}
