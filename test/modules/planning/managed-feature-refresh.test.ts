import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openF007Fixture, F007_NOW_BASE } from '../../helpers/planning/p05-1-f007-fixture.ts';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';

it('refreshes only a draft Feature own managed requirements and preserves Task identity and strategy', async () => {
  const f = await openF007Fixture({ prefix: 'managed-feature-refresh-' });
  try {
    const owner = createLocalOwnerPrincipal();
    const submit = (operation: string, payload: unknown, expectedRevision?: number, commandId = randomUUID()) =>
      f.core.commandService.submit(owner, { schemaVersion: 5, operation, payload, commandId,
        issuedAt: new Date(F007_NOW_BASE).toISOString(), scope: { kind: 'project', projectId: f.projectId },
        ...(expectedRevision === undefined ? {} : { expectedRevision }) });
    const phase = f.query('SELECT phase_id FROM features WHERE id=?', f.featureId).phase_id as string;
    const revision = f.query('SELECT revision FROM phases WHERE id=?', phase).revision as number;
    await f.core.managedDocuments.writeDraft(owner, f.projectId, { path: 'prd/refresh.md', content: '# Own PRD\nKeep existing tasks.' });
    const plan = { schemaVersion: 1, feature: { title: 'Refresh target' }, tasks: [{
      id: 'refresh-task', title: 'Keep task', complexity: 'low', acceptance: { criteria: ['Keep identity'] }, dependsOn: [],
    }] };
    const imported = await submit('feature.plan.import', { phaseId: phase, plan, documents: [{ path: 'prd/refresh.md', role: 'prd' }] }, revision);
    expect(imported.status).toBe('completed');
    const featureId = (imported as { result: { feature: { id: string } } }).result.feature.id;
    const before = f.query('SELECT execution_config FROM tasks WHERE id=?', 'refresh-task');
    const original = f.query('SELECT plan_digest FROM features WHERE id=?', featureId);
    await expect(submit('feature.plan.decide', { featureId, planDigest: original.plan_digest,
      decision: 'approve', reason: 'missing snapshot' }, 1))
      .rejects.toMatchObject({ details: { reason: 'managed_document_context_missing' } });
    const commandId = randomUUID();
    const payload = { featureId, plan, managedDocuments: true };
    const refreshed = await submit('feature.plan.revise', payload, 1, commandId);
    expect(refreshed.status).toBe('completed');
    const after = f.query('SELECT execution_config,requirements_refs FROM tasks WHERE id=?', 'refresh-task');
    expect(after.execution_config).toBe(before.execution_config);
    const refs = JSON.parse(after.requirements_refs as string);
    expect(refs).toHaveLength(1);
    const artifact = await f.core.artifactStore.getArtifactInputRef(f.projectId, refs[0].artifactId);
    expect(artifact.locator).toContain(`managed-documents/contexts/${featureId}/`);
    const replayed = await submit('feature.plan.revise', payload, 1, commandId);
    expect(replayed.replayed).toBe(true);
    await expect(submit('feature.plan.revise', payload, 1)).rejects.toMatchObject({ code: 'conflict' });
  } finally { await f.close(); }
}, 60000);
