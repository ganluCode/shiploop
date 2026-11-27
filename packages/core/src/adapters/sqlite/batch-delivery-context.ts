import { createHash } from 'node:crypto';
import { stableStringify } from '../../ports/feature-plan.js';
import { StorageError } from '../../ports/errors.js';
import type { CommandTransaction } from '../../ports/atomic-commands.js';
import type { SqliteStorageSession } from './session.js';
import { createSqliteAtomicCommandStore } from './atomic-commands.js';
import { createSqliteDeliveredPredecessorReader } from './delivered-predecessor.js';
import { mergeEffectiveSettings } from '../../application/effective-settings.js';
import { buildPhaseIntegrationCheckPlan } from '../../application/feature-closeout-plan.js';
import { computeDeliveryPolicyDigest, resolveDeliveryPolicyForUse } from '../../ports/delivery-policy.js';
import { computePhaseDeliveryDagDigest, enumeratePhaseDeliveryLeaves } from '../../application/phase-delivery-approval.js';
import { resolveBatchTargetBaseline } from '../../application/batch-target-baseline.js';
import type { BatchFinalizationBatchSnapshot, BatchFinalizationLeafEvidence } from '../../application/batch-leaf-finalization.js';

export const batchDeliveryHash = (value: unknown) => createHash('sha256').update(stableStringify(value)).digest('hex');
export function batchDeliveryFailure(reason: string): never {
  throw new StorageError('conflict', 'BatchDelivery', reason, { details: { reason } });
}

export interface BatchDeliveryDependency {
  readonly featureId: string;
  readonly dependsOnId: string;
}

export function selectBatchDeliveryScope(
  batchFeatureIds: readonly string[],
  currentEdges: readonly BatchDeliveryDependency[],
  frozenEdges?: readonly BatchDeliveryDependency[],
): { readonly featureIds: string[]; readonly edges: BatchDeliveryDependency[] } {
  const edges = frozenEdges ?? currentEdges;
  const selected = new Set(batchFeatureIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of edges) {
      if (selected.has(edge.featureId) && !selected.has(edge.dependsOnId)) {
        selected.add(edge.dependsOnId);
        changed = true;
      }
    }
  }
  return {
    featureIds: [...selected].sort(),
    edges: edges.filter(edge => selected.has(edge.featureId) && selected.has(edge.dependsOnId)),
  };
}

/** Current facts only; filesystem, process and Artifact checks belong outside this transaction. */
export function createSqliteBatchDeliveryContext(session: SqliteStorageSession) {
  const atomic = createSqliteAtomicCommandStore(session);
  const delivered = createSqliteDeliveredPredecessorReader(session);
  function read(tx: CommandTransaction, projectId: string, batchId: string) {
    const batch = tx.getExecutionBatch(projectId, batchId);
    const phase = tx.getPhase(projectId, batch.phaseId);
    const binding = tx.getRepositoryBinding(projectId);
    if (tx.getProject(projectId).status !== 'active' || phase.status !== 'open') batchDeliveryFailure('project_or_phase_not_active');
    if (batch.status !== 'succeeded') batchDeliveryFailure('batch_not_succeeded');
    const approved = !!session.database.prepare("SELECT id FROM command_receipts WHERE project_id=? AND operation='execution.start' AND status='accepted' AND operation_id=?")
      .get(projectId, batchId);
    if (!approved) batchDeliveryFailure('committed_authorization_required');
    const batchFeatureIds = [...tx.listExecutionBatchMemberFeatureIds(projectId, batchId)].sort();
    const phaseFeatureIds = (session.database.prepare('SELECT id FROM features WHERE project_id=? AND phase_id=? ORDER BY id')
      .all(projectId, phase.id) as { id: string }[]).map(row => row.id);
    const phaseEdges = (session.database.prepare('SELECT feature_id,depends_on_id FROM feature_dependencies WHERE project_id=? AND phase_id=? ORDER BY feature_id,depends_on_id')
      .all(projectId, phase.id) as { feature_id: string; depends_on_id: string }[]).map(row => ({ featureId: row.feature_id, dependsOnId: row.depends_on_id }));
    const scopeSnapshot = batch.scopeSnapshot;
    const frozenEdges = scopeSnapshot.dependencies;
    if (frozenEdges !== undefined && (!Array.isArray(frozenEdges)
      || frozenEdges.some(edge => typeof edge !== 'object' || edge === null
        || typeof (edge as { featureId?: unknown }).featureId !== 'string'
        || typeof (edge as { dependsOnId?: unknown }).dependsOnId !== 'string'))) {
      batchDeliveryFailure('invalid_batch_dependency_snapshot');
    }
    const selectedScope = selectBatchDeliveryScope(
      batchFeatureIds,
      phaseEdges,
      frozenEdges as readonly BatchDeliveryDependency[] | undefined,
    );
    const featureIds = selectedScope.featureIds;
    const edges = selectedScope.edges;
    const leaves = enumeratePhaseDeliveryLeaves(featureIds, edges);
    if (leaves.length < 1) batchDeliveryFailure('no_batch_leaf_set');
    // The candidate must cover upstream Features delivered in earlier Batches too.
    const members = featureIds.map(id => delivered.readInTransaction(tx, projectId, id, binding));
    const global = tx.getGlobalSettingsOrNull(), project = tx.getProjectSettingsOrNull(projectId);
    const settings = mergeEffectiveSettings({ global: global && { scopeRevision: global.revision, payload: global.payload },
      project: project && { scopeRevision: project.revision, payload: project.payload } });
    const policy = buildPhaseIntegrationCheckPlan(settings.policies.verification?.value, phase.id, leaves);
    if (policy.status !== 'ready' || !policy.selectedChecks.length) batchDeliveryFailure(policy.reasonCode==='phase_integration_checks_missing' ? policy.reasonCode : 'verification_plan_unavailable');
    const delivery = resolveDeliveryPolicyForUse(settings.policies.deliveryPolicy?.value);
    if (delivery.status !== 'ready') batchDeliveryFailure(delivery.reason);
    if (members.some(member => member.feature.phaseId !== phase.id || member.feature.planDigest === null)) batchDeliveryFailure('phase_members_changed');
    if (session.database.prepare(`SELECT id FROM tasks WHERE project_id=? AND feature_id IN (${featureIds.map(() => '?').join(',')}) AND manual_block<>0 LIMIT 1`).get(projectId,...featureIds)) batchDeliveryFailure('manual_block');
    const active = session.database.prepare("SELECT id FROM runs WHERE project_id=? AND feature_id IN (" + featureIds.map(() => '?').join(',') + ") AND status IN ('queued','running','pausing','paused','cancelling') LIMIT 1").get(projectId,...featureIds);
    if (active) batchDeliveryFailure('active_execution');
    const currentRuns = members.map(member => member.run).filter(run => run.batchId === batchId);
    const targetBaseline = resolveBatchTargetBaseline(currentRuns, runId => tx.getExecutionRun(projectId, runId));
    if (!targetBaseline || !binding.gitCommonDir) batchDeliveryFailure('target_baseline_ambiguous');
    const inputs = members.map(member => ({ inputId: member.feature.id, digest: member.feature.planDigest! }));
    const strategySummary = { policyDigest: batchDeliveryHash(policy), deliveryPolicyDigest: computeDeliveryPolicyDigest(settings.policies.deliveryPolicy?.value),
      phaseRevision: phase.revision, dagDigest: computePhaseDeliveryDagDigest(featureIds, edges) };
    const snapshot: BatchFinalizationBatchSnapshot = { schemaVersion: 1, projectId, phaseId: phase.id, batchId,
      revision: batch.revision, status: 'succeeded', approved, featureIds,
      dependencies: edges.filter(edge => featureIds.includes(edge.featureId) && featureIds.includes(edge.dependsOnId)),
      targetBaseline, approvedInputs: inputs, verificationScope: policy.selectedCheckKeys, strategySummary };
    const coverage = (id: string, seen = new Set<string>()): Set<string> => {
      if (seen.has(id)) return seen;
      seen.add(id);
      for (const edge of edges.filter(edge => edge.featureId === id)) coverage(edge.dependsOnId, seen);
      return seen;
    };
    const evidence = leaves.map(id => {
      const member = members.find(member => member.feature.id === id)!;
      return { member, evidence: { featureId: id, featureStatus: 'completed', deliveryStatus: 'succeeded', revision: member.feature.revision,
        commitSha: member.operation.actualCommit!, repoIdentity: binding.repoIdentity,
        coveredInputs: inputs.filter(input => coverage(id).has(input.inputId)), evidenceId: member.operation.intent.operationId,
        evidenceDigest: batchDeliveryHash(member.operation.receipt), evidenceFresh: true, commitExists: false, branchHead: null } satisfies BatchFinalizationLeafEvidence };
    });
    return { batch, phase, binding, settings, delivery: delivery.policy, policy, snapshot, evidence, members,
      allIds: featureIds, edges, phaseAllIds: phaseFeatureIds, phaseEdges };
  }
  return { atomic, read, snapshot: (projectId: string, batchId: string) => atomic.transact('BatchDelivery.snapshot', tx => read(tx, projectId, batchId)) };
}
