import { createHash, randomUUID } from 'node:crypto';
import type { SqliteStorageSession } from './session.js';
import type { FinalizationCompletionResult } from '../../ports/finalization-completion.js';
import { finalizationCloseoutId, projectFinalizationCloseoutReceipt, type FinalizationCloseoutReceipt } from '../../application/finalization-closeout-observation.js';

type RunRow = { id: string; project_id: string; feature_id: string; batch_id: string; revision: number; status: string; input_snapshot: string };
type AnchorRow = { id: string; run_id: string; feature_id: string; task_id: string; execution_version: number; input_snapshot: string };
type EventRow = { id: string; sequence: number; occurred_at: number; payload: string; event_type: string };
type GitRow = { run_id: string; feature_id: string; operation_type: string; execution_version: number; verification_refs: string; status: string };
type VerificationRow = { id: string; run_id: string; feature_id: string; attempt_id: string; execution_version: number; operation: string; status: string; environment_summary: string; code_digest: string };

/** Only immutable scope/provenance is used on replay; never the newest Run or today's Task state. */
function readIdentity(session: SqliteStorageSession, projectId: string, runId: string, attemptId: string) {
  const db = session.database;
  const run = db.prepare('SELECT id,project_id,feature_id,batch_id,revision,status,input_snapshot FROM runs WHERE project_id=? AND id=?')
    .get(projectId, runId) as RunRow | undefined;
  const anchor = db.prepare('SELECT id,run_id,feature_id,task_id,execution_version,input_snapshot FROM attempts WHERE project_id=? AND id=?')
    .get(projectId, attemptId) as AnchorRow | undefined;
  if (!run || !anchor || run.feature_id !== anchor.feature_id) throw Error('finalization_observation_identity');
  const scope = JSON.parse(run.input_snapshot).finalization as { kind?: string; historicalRunId?: string; historicalBatchId?: string;
    planDigest?: string; retainedTaskIds?: string[] } | undefined;
  const snapshot = JSON.parse(anchor.input_snapshot) as { approval?: { planDigest?: string } };
  const historical = db.prepare('SELECT feature_id,batch_id,status FROM runs WHERE project_id=? AND id=?')
    .get(projectId, anchor.run_id) as { feature_id: string; batch_id: string; status: string } | undefined;
  if (scope?.kind !== 'finalization-only' || typeof scope.historicalRunId !== 'string' || scope.historicalBatchId !== run.batch_id
    || !scope.retainedTaskIds?.includes(anchor.task_id) || !scope.planDigest || snapshot.approval?.planDigest !== scope.planDigest
    || !historical || historical.feature_id !== run.feature_id || historical.batch_id !== run.batch_id
    || !['succeeded', 'failed', 'cancelled'].includes(historical.status)) throw Error('finalization_observation_anchor');
  return { run, anchor };
}

function validateReferences(session: SqliteStorageSession, value: FinalizationCloseoutReceipt) {
  const db = session.database;
  let git: GitRow | undefined;
  if (value.gitOperationId) {
    git = db.prepare('SELECT run_id,feature_id,operation_type,execution_version,verification_refs,status FROM git_operations WHERE project_id=? AND id=?')
      .get(value.projectId, value.gitOperationId) as GitRow | undefined;
    const sourceRun = git && db.prepare('SELECT feature_id,batch_id,status FROM runs WHERE project_id=? AND id=?')
      .get(value.projectId, git.run_id) as { feature_id: string; batch_id: string; status: string } | undefined;
    if (!git || git.feature_id !== value.featureId || git.operation_type !== 'feature_final_commit'
      || !sourceRun || sourceRun.feature_id !== value.featureId || sourceRun.batch_id !== value.batchId
      || !['succeeded', 'failed', 'cancelled'].includes(sourceRun.status)) throw Error('finalization_observation_git');
  }
  if (value.verificationBatchId) {
    const batch = db.prepare('SELECT id,run_id,feature_id,attempt_id,execution_version,operation,status,environment_summary,code_digest FROM verification_batches WHERE project_id=? AND id=?')
      .get(value.projectId, value.verificationBatchId) as VerificationRow | undefined;
    if (!batch || batch.feature_id !== value.featureId || batch.operation !== 'FeatureVerification.full') throw Error('finalization_observation_verification');
    const provenance = readIdentity(session, value.projectId, value.runId, batch.attempt_id).anchor;
    if (provenance.run_id !== batch.run_id || provenance.execution_version !== batch.execution_version) throw Error('finalization_observation_verification_anchor');
    const control = JSON.parse(batch.environment_summary).verificationControlRunId;
    const refs = git ? JSON.parse(git.verification_refs) as { kind: string; id: string; digest: string }[] : [];
    const linked = refs.some(ref => ref.kind === 'verification_batch' && ref.id === batch.id && ref.digest === batch.code_digest);
    if (control !== value.runId && !linked) throw Error('finalization_observation_verification_control');
    if (value.completionStatus === 'completed' && (batch.status !== 'passed' || !linked)) throw Error('finalization_observation_unverified');
  }
  if (value.completionStatus === 'completed' && (!git || !['succeeded', 'no_change'].includes(git.status))) throw Error('finalization_observation_undelivered');
  if (value.stateEvent) {
    const event = db.prepare('SELECT id,sequence,occurred_at,payload,event_type FROM state_events WHERE project_id=? AND id=? AND aggregate_type=\'feature\' AND aggregate_id=?')
      .get(value.projectId, value.stateEvent.id, value.featureId) as EventRow | undefined;
    const payload = event ? JSON.parse(event.payload) as { runId?: string; batchId?: string; operationId?: string; outcome?: string; deliveryStatus?: string } : undefined;
    if (!event || event.sequence !== value.stateEvent.sequence || event.occurred_at !== value.occurredAtUtcMs
      || payload?.runId !== value.runId || payload.batchId !== value.batchId
      || payload.deliveryStatus !== value.deliveryStatus || (payload.operationId ?? undefined) !== value.gitOperationId
      || value.completionStatus === 'completed' && (event.event_type !== 'feature.finalized' || payload.outcome !== 'completed')) throw Error('finalization_observation_event');
  }
}

/** Revalidate frozen receipt identity, not mutable Feature status or a fresh planner result. */
export function readFinalizationCloseoutReceipt(session: SqliteStorageSession, row: {
  project_id: string; attempt_id: string; notification_id: string; request_digest: string; receipt: string;
}): FinalizationCloseoutReceipt {
  if (Buffer.byteLength(row.receipt) > 8192 || createHash('sha256').update(row.receipt).digest('hex') !== row.request_digest) throw Error('finalization_observation_digest');
  const value = JSON.parse(row.receipt) as FinalizationCloseoutReceipt;
  if (value.projectId !== row.project_id || value.attemptId !== row.attempt_id || row.notification_id !== finalizationCloseoutId(value)
    || !projectFinalizationCloseoutReceipt(value, 'validation')) throw Error('finalization_observation_receipt');
  const { run, anchor } = readIdentity(session, value.projectId, value.runId, value.attemptId);
  if (run.feature_id !== value.featureId || run.batch_id !== value.batchId || run.revision < value.runRevision
    || anchor.run_id !== value.anchorRunId || anchor.task_id !== value.taskId || anchor.execution_version !== value.executionVersion) throw Error('finalization_observation_identity');
  validateReferences(session, value);
  return value;
}

/** Auxiliary journal transaction after business settlement. Existing receipts retain their original time. */
export function recordFinalizationCloseoutObservation(session: SqliteStorageSession, value: {
  result: FinalizationCompletionResult; runRevision: number; occurredAtUtcMs: number;
}, anchorId: string): void {
  const db = session.database, result = value.result;
  if (db.inTransaction) throw Error('finalization_observation_uncommitted');
  if (result.status === 'not_finalization_run') return;
  const completionStatus = result.status === 'already_completed' || result.status === 'no_change' ? 'completed' : result.status;
  session.transactWrite('Finalization.closeoutObservation', () => {
    const { run, anchor } = readIdentity(session, result.projectId, result.runId, anchorId);
    if (run.revision !== value.runRevision || run.status !== result.runStatus || run.feature_id !== result.featureId
      || run.batch_id !== result.batchId) throw Error('finalization_observation_stale');
    const id = `finalization-closeout-observation:${run.id}:${run.revision}:${completionStatus}`;
    // A repeated call on a settled Run may return control_interrupted instead
    // of the original result. Preserve the already frozen settlement receipt.
    if (['succeeded', 'failed', 'cancelled'].includes(run.status) && db.prepare(`SELECT 1 FROM attempt_notifications
      WHERE project_id=? AND notification_id LIKE 'finalization-closeout-observation:%' AND json_valid(receipt)
      AND json_extract(receipt,'$.runId')=? AND json_extract(receipt,'$.runRevision')=? LIMIT 1`)
      .get(result.projectId, run.id, run.revision)) return;
    if (db.prepare('SELECT 1 FROM attempt_notifications WHERE project_id=? AND notification_id=? LIMIT 1').get(result.projectId, id)) return;
    const event = db.prepare(`SELECT id,sequence,occurred_at,payload,event_type FROM state_events
      WHERE project_id=? AND aggregate_type='feature' AND aggregate_id=? AND json_valid(payload)
      AND event_type IN ('feature.finalized','feature.finalization_blocked')
      AND json_extract(payload,'$.runId')=? ORDER BY sequence DESC LIMIT 1`)
      .get(result.projectId, result.featureId, run.id) as EventRow | undefined;
    const payload = event ? JSON.parse(event.payload) as { outcome?: string; deliveryStatus?: string; operationId?: string | null } : undefined;
    // Only a result backed by the corresponding persisted settlement uses that event's identity/time.
    const settled = event && payload?.deliveryStatus === result.deliveryStatus
      && (completionStatus === 'completed' ? payload.outcome === 'completed'
        : completionStatus === 'awaiting_approval' ? payload.outcome === 'awaiting_approval'
          : ['commit_failed', 'reconcile_required', 'invalidated'].includes(completionStatus) && ['partial', 'failed'].includes(payload.outcome ?? ''));
    const operationId = settled ? payload?.operationId ?? undefined : result.commit.operationId ?? undefined;
    let verificationBatchId: string | undefined;
    if (operationId) {
      const op = db.prepare('SELECT verification_refs FROM git_operations WHERE project_id=? AND id=?').get(result.projectId, operationId) as { verification_refs: string } | undefined;
      const ids = op ? (JSON.parse(op.verification_refs) as { kind: string; id: string }[]).filter(ref => ref.kind === 'verification_batch').map(ref => ref.id) : [];
      const featureBatches = ids.filter(id => Boolean(db.prepare(`SELECT 1 FROM verification_batches WHERE project_id=? AND id=? AND operation='FeatureVerification.full'`).get(result.projectId, id)));
      if (featureBatches.length === 1) verificationBatchId = featureBatches[0];
    }
    const receipt: FinalizationCloseoutReceipt = { schemaVersion: 1, projectId: run.project_id, featureId: run.feature_id,
      runId: run.id, batchId: run.batch_id, runRevision: run.revision, anchorRunId: anchor.run_id, attemptId: anchor.id,
      taskId: anchor.task_id, executionVersion: anchor.execution_version, completionStatus, runStatus: result.runStatus,
      featureStatus: result.featureStatus, deliveryStatus: result.deliveryStatus as FinalizationCloseoutReceipt['deliveryStatus'],
      occurredAtUtcMs: settled ? event.occurred_at : value.occurredAtUtcMs,
      ...(settled ? { stateEvent: { id: event.id, sequence: event.sequence } } : {}),
      ...(operationId ? { gitOperationId: operationId } : {}), ...(verificationBatchId ? { verificationBatchId } : {}) };
    const body = JSON.stringify(receipt), digest = createHash('sha256').update(body).digest('hex');
    readFinalizationCloseoutReceipt(session, { project_id: run.project_id, attempt_id: anchor.id, notification_id: id, request_digest: digest, receipt: body });
    db.prepare('INSERT INTO attempt_notifications (id,project_id,attempt_id,notification_id,request_digest,receipt) VALUES (?,?,?,?,?,?)')
      .run(randomUUID(), run.project_id, anchor.id, id, digest, body);
  });
}
