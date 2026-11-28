import { expect, it } from 'vitest';
import { confirmCloseoutReferences, recordCloseoutObservation } from '../../../packages/core/src/adapters/sqlite/feature-closeout-observation.ts';
import type { FeatureCloseoutRecord } from '../../../packages/core/src/ports/feature-closeout.ts';

it('writes one immutable receipt for the durable closeout revision and never rewrites its time', () => {
  const record: FeatureCloseoutRecord = { projectId: 'project', runId: 'run', featureId: 'feature', inputDigest: 'a'.repeat(64),
    stage: 'completed', revision: 5, owner: 'owner', repairCount: 0, maxRepairs: 0, evidenceRef: 'verification', reason: null };
  const rows: unknown[][] = [];
  const database = { inTransaction: false, prepare(sql: string) {
    return { get() {
      if (sql.includes('FROM feature_closeouts')) return { stage: 'completed', revision: 5, input_digest: record.inputDigest, feature_id: 'feature', evidence_ref: 'verification', reason: null };
      if (sql.includes('FROM attempts')) return { id: 'attempt', run_id: 'run' };
      if (sql.includes('FROM attempt_notifications')) return rows.length ? { exists: 1 } : undefined;
      if (sql.includes('FROM state_events')) return { payload: JSON.stringify({ outcome: 'completed', deliveryStatus: 'succeeded', operationId: 'git' }) };
      if (sql.includes('FROM git_operations')) return { exists: 1 };
      throw Error(`unexpected query ${sql}`);
    }, run(...args: unknown[]) { rows.push(args); } };
  } };
  const session = { database, transactWrite: (_name: string, callback: () => void) => callback() };
  const anchor = { id: 'attempt', taskId: 'task', executionVersion: 1, batchId: 'batch' };
  recordCloseoutObservation(session as never, record, anchor, () => 1000);
  recordCloseoutObservation(session as never, record, anchor, () => 2000);
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]![5] as string)).toMatchObject({ occurredAtUtcMs: 1000, record: { runId: 'run', revision: 5 },
    attemptId: 'attempt', gitOperationId: 'git' });
});

it('refuses a completed ledger without its matching successful verification/Git evidence', () => {
  const record: FeatureCloseoutRecord = { projectId: 'project', runId: 'run', featureId: 'feature', inputDigest: 'a'.repeat(64),
    stage: 'completed', revision: 5, owner: 'owner', repairCount: 0, maxRepairs: 0, evidenceRef: 'verification', reason: null };
  const session = { database: { prepare: () => ({ get: () => undefined }) } };
  expect(() => confirmCloseoutReferences(session as never, record, 'git')).toThrow('closeout_success_unconfirmed');
  expect(() => confirmCloseoutReferences(session as never, { ...record, stage: 'blocked' }, 'git')).not.toThrow();
});
