import { createHash, randomUUID } from 'node:crypto';
import type { SqliteStorageSession } from './session.js';
import type { FeatureCloseoutRecord } from '../../ports/feature-closeout.js';
import { closeoutObservationId, projectCloseoutReceipt, type CloseoutObservationReceipt } from '../../application/feature-closeout-observation.js';
import { readTaskEvidenceRunIds } from './task-evidence-runs.js';

/** Best effort journal entry, written after the authoritative closeout transaction. */
export function recordCloseoutObservation(session: SqliteStorageSession, record: FeatureCloseoutRecord, anchor: {
  id: string; taskId: string; executionVersion: number; batchId: string; operationId?: string;
}, now: () => number): void {
  const db = session.database;
  if (db.inTransaction) throw Error('closeout_observation_uncommitted');
  session.transactWrite('FeatureCloseout.observation', () => {
    const row = db.prepare(`SELECT stage,revision,input_digest,feature_id,evidence_ref,reason FROM feature_closeouts
      WHERE project_id=? AND run_id=?`).get(record.projectId, record.runId) as {
      stage: string; revision: number; input_digest: string; feature_id: string; evidence_ref: string | null; reason: string | null;
    } | undefined;
    const owner = db.prepare(`SELECT a.id,a.run_id FROM attempts a JOIN runs r ON r.project_id=a.project_id AND r.id=?
      WHERE a.project_id=? AND a.id=? AND a.feature_id=? AND a.task_id=?
      AND a.execution_version=? AND r.batch_id=? AND r.feature_id=?`).get(record.runId, record.projectId, anchor.id,
      record.featureId, anchor.taskId, anchor.executionVersion, anchor.batchId, record.featureId) as { id: string; run_id: string } | undefined;
    if (owner && owner.run_id !== record.runId && !readTaskEvidenceRunIds(session, record).has(owner.run_id)) throw Error('closeout_anchor_invalid');
    if (!row || !owner || row.stage !== record.stage || row.revision !== record.revision || row.input_digest !== record.inputDigest
      || row.feature_id !== record.featureId || row.evidence_ref !== record.evidenceRef || row.reason !== record.reason) throw Error('closeout_observation_identity');
    const id = `feature-closeout-observation:${record.runId}:${record.revision}`;
    if (db.prepare('SELECT 1 FROM attempt_notifications WHERE project_id=? AND attempt_id=? AND notification_id=?')
      .get(record.projectId, anchor.id, id)) return;
    const event = db.prepare(`SELECT payload FROM state_events WHERE project_id=? AND aggregate_type='feature' AND aggregate_id=?
      AND event_type IN ('feature.finalized','feature.finalization_blocked') AND json_valid(payload)
      AND json_extract(payload,'$.runId')=? ORDER BY sequence DESC LIMIT 1`).get(record.projectId, record.featureId, record.runId) as { payload: string } | undefined;
    const payload = event ? JSON.parse(event.payload) as { outcome?: string; deliveryStatus?: string; operationId?: string | null } : undefined;
    const disposition = payload?.outcome === 'awaiting_approval' ? 'awaiting_approval' as const
      : payload?.deliveryStatus === 'pending' ? 'delivery_pending' as const
        : payload?.deliveryStatus === 'failed' ? 'delivery_failed' as const : undefined;
    const operationId = payload?.operationId ?? anchor.operationId;
    if (operationId && !db.prepare(`SELECT 1 FROM git_operations WHERE project_id=? AND id=? AND feature_id=? AND run_id=?
      AND operation_type='feature_final_commit'`).get(record.projectId, operationId, record.featureId, record.runId)) throw Error('closeout_git_identity');
    const receipt: CloseoutObservationReceipt = { schemaVersion: 1, record, occurredAtUtcMs: now(), attemptId: anchor.id,
      taskId: anchor.taskId, batchId: anchor.batchId, executionVersion: anchor.executionVersion,
      ...(disposition ? { disposition } : {}), ...(operationId ? { gitOperationId: operationId } : {}) };
    if (closeoutObservationId(receipt) !== id || !projectCloseoutReceipt(receipt, 'validation')) throw Error('closeout_observation_invalid');
    const body = JSON.stringify(receipt);
    db.prepare('INSERT INTO attempt_notifications (id,project_id,attempt_id,notification_id,request_digest,receipt) VALUES (?,?,?,?,?,?)')
      .run(randomUUID(), record.projectId, anchor.id, id, createHash('sha256').update(body).digest('hex'), body);
  });
}
