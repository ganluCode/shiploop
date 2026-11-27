import { StorageError } from '../../ports/errors.js';
import type { CommandTransaction } from '../../ports/atomic-commands.js';
import type { SqliteStorageSession } from './session.js';
import { createSqliteVerificationStore } from './verification-store.js';
import { verifyDeliveredPlanApprovalInTransaction } from '../../application/plan-approval-verification.js';
import { isFinalizationOnlyRun } from '../../ports/finalization-execution.js';
import { readTaskEvidenceRunIds } from './task-evidence-runs.js';

function fail(reason: string): never {
  throw new StorageError('conflict', 'DagIntegration.predecessor', 'Delivered predecessor evidence is not current', { details: { reason } });
}

/** Reads only immutable delivery facts within the caller's transaction. */
export function createSqliteDeliveredPredecessorReader(session: SqliteStorageSession) {
  const db = session.database, verification = createSqliteVerificationStore(session);
  return {
    readInTransaction(tx: CommandTransaction, projectId: string, featureId: string,
      binding: ReturnType<CommandTransaction['getRepositoryBinding']>) {
      const feature = tx.getFeaturePlan(projectId, featureId).feature;
      if (feature.status !== 'completed' || feature.deliveryStatus !== 'succeeded') fail('dependency_pending');
      const row = db.prepare(`SELECT id FROM git_operations WHERE project_id=? AND feature_id=?
        AND operation_type='feature_final_commit' AND status IN ('succeeded','no_change') ORDER BY settled_at DESC,id DESC LIMIT 1`)
        .get(projectId, featureId) as { id: string } | undefined;
      if (!row) fail('missing_delivery_evidence');
      const operation = tx.getGitOperation(projectId, row.id);
      if (!operation.receipt || !operation.actualCommit || !operation.actualTree || operation.intent.repoIdentity !== binding.repoIdentity
        || operation.intent.repositoryBindingId !== binding.id || !operation.intent.verificationRefs.some(ref => ref.kind === 'verification_batch')) fail('missing_delivery_evidence');
      const finalized = db.prepare(`SELECT payload FROM state_events WHERE project_id=? AND aggregate_type='feature'
        AND aggregate_id=? AND event_type='feature.finalized' ORDER BY aggregate_revision DESC,rowid DESC LIMIT 1`)
        .get(projectId, featureId) as { payload: string } | undefined;
      if (!finalized) fail('missing_delivery_evidence');
      const closure = JSON.parse(finalized.payload) as { runId?: unknown; batchId?: unknown; operationId?: unknown; outcome?: unknown; deliveryStatus?: unknown };
      if (closure.operationId !== operation.intent.operationId || closure.outcome !== 'completed'
        || closure.deliveryStatus !== 'succeeded' || typeof closure.runId !== 'string') fail('delivery_not_current');
      const run = tx.getExecutionRun(projectId, closure.runId);
      if (run.status !== 'succeeded' || closure.batchId !== run.batchId) fail('delivery_not_current');
      const lineage = readTaskEvidenceRunIds(session, { projectId, featureId, runId: run.id });
      const controlLineage = new Set<string>();
      let historical = run;
      while (true) {
        if (controlLineage.size >= 8 || controlLineage.has(historical.id) || historical.projectId !== projectId
          || historical.featureId !== featureId || historical.batchId !== run.batchId
          || historical.inputSnapshot.planDigest !== feature.planDigest
          || !['succeeded', 'failed', 'cancelled'].includes(historical.status)) fail('delivery_not_current');
        lineage.add(historical.id);
        controlLineage.add(historical.id);
        if (!isFinalizationOnlyRun(historical)) break;
        const scope = historical.inputSnapshot.finalization as { historicalRunId?: unknown };
        if (typeof scope.historicalRunId !== 'string') fail('delivery_not_current');
        historical = tx.getExecutionRun(projectId, scope.historicalRunId);
      }
      if (!lineage.has(operation.intent.runId)) fail('delivery_not_current');
      const first = verification.getVerificationBatch(projectId, operation.intent.verificationRefs.find(ref => ref.kind === 'verification_batch')!.id);
      const approval = verifyDeliveredPlanApprovalInTransaction(tx, projectId, featureId, first.policyDigest);
      if (run.featureId !== featureId || run.status !== 'succeeded' || !approval.validity.valid
        || approval.planDigest !== run.inputSnapshot.planDigest) fail('delivery_not_current');
      for (const ref of operation.intent.verificationRefs) if (ref.kind === 'verification_batch') {
        const evidence = verification.getVerificationBatch(projectId, ref.id);
        if (evidence.status !== 'passed' || evidence.featureId !== featureId || !lineage.has(evidence.runId)
          || evidence.policyDigest !== approval.checkPolicyDigest) fail('delivery_not_current');
      }
      return { feature, operation, run };
    },
  };
}
