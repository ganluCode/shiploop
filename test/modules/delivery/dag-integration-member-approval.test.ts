import { afterEach, expect, it } from 'vitest';
import { createSqliteDagIntegrationContext, integrationHash } from '../../../packages/core/src/adapters/sqlite/dag-integration-context.ts';
import { verifyFeaturePlanApprovalInTransaction } from '../../../packages/core/src/application/plan-approval-verification.ts';
import { openBudgetFixture, NOW } from '../../helpers/p03-3/budget-fixture.ts';

const fixtures: Awaited<ReturnType<typeof openBudgetFixture>>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });

it.each(['member', 'legacy', 'wrong-policy', 'wrong-decision', 'wrong-plan'])(
  'DAG integration checks the frozen %s approval before verification', async mode => {
    const f = await openBudgetFixture();
    fixtures.push(f);
    const ids = await f.start();
    const db = f.session.database;
    db.prepare(`INSERT INTO features
      (id, created_at, project_id, updated_at, phase_id, title, status, plan_status, labels, source_refs, delivery_status)
      VALUES ('parent', ?, ?, ?, 'phase-1', 'Parent', 'completed', 'approved', '[]', '[]', 'succeeded')`)
      .run(NOW, f.projectId, NOW);
    db.prepare(`INSERT INTO feature_dependencies
      (id, created_at, project_id, updated_at, phase_id, feature_id, depends_on_id)
      VALUES ('edge', ?, ?, ?, 'phase-1', ?, 'parent')`).run(NOW, f.projectId, NOW, f.featureId);
    const context = createSqliteDagIntegrationContext(f.session, { nowUtcMs: () => NOW });
    expect(() => f.atomic.transact('test-member-approval', tx => {
      const run = tx.getExecutionRun(f.projectId, ids.runId);
      const batch = tx.getExecutionBatch(f.projectId, ids.batchId);
      const binding = tx.getRepositoryBinding(f.projectId);
      const approval = verifyFeaturePlanApprovalInTransaction(tx, f.projectId, f.featureId);
      expect(approval.validity.valid).toBe(true);
      const frozen = { planDigest: approval.planDigest, checkPolicyDigest: approval.checkPolicyDigest,
        decisionId: approval.currentDecision!.id };
      if (mode === 'wrong-policy') frozen.checkPolicyDigest = 'changed-policy';
      if (mode === 'wrong-decision') frozen.decisionId = 'different-decision';
      if (mode === 'wrong-plan') frozen.planDigest = 'different-plan';
      const material = { schemaVersion: 1, repositoryBindingId: binding.id,
        repositoryBindingRevision: binding.bindingRevision, repoIdentity: binding.repoIdentity,
        targetBaseline: 'a'.repeat(40), scopeFeatureIds: [f.featureId], dagDigest: 'b'.repeat(64),
        dependencies: [{ featureId: f.featureId, dependsOnId: 'parent', revision: 1 }] };
      const configSnapshot = mode === 'legacy' ? { ...batch.configSnapshot, approval: frozen }
        : { ...batch.configSnapshot, approval: { checkPolicyDigest: 'aggregate-policy' },
          members: [{ featureId: 'other', approval: { checkPolicyDigest: 'other-policy' } },
            { featureId: f.featureId, approval: frozen }] };
      const reader = { ...tx,
        getExecutionRun: () => ({ ...run, inputSnapshot: { ...run.inputSnapshot,
          integrationAuthorization: { ...material, authorizationDigest: integrationHash(material) } } }),
        getExecutionBatch: () => ({ ...batch, configSnapshot }),
      };
      context.read(reader, f.projectId, ids.runId);
    })).toThrow(expect.objectContaining({ details: { reason:
      mode === 'member' || mode === 'legacy' ? 'verification_plan_unavailable' : 'approval_not_current' } }));
  },
);
