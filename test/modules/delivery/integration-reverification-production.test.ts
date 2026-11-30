import { randomUUID } from 'node:crypto';
import { writeFile, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { commitAll } from '../../helpers/git-repo.ts';
import { createSqliteDagIntegrationContext } from '../../../packages/core/src/adapters/sqlite/dag-integration-context.ts';

it.each([false, true, 'preparation'] as const)('reacquires released integration resources without rerunning delivered features (unlimited=%s)', async unlimited => {
  const marker = join('/tmp', `integration-reverify-${randomUUID()}`);
  const check = { checkKey: 'tests', scope: 'module' as const, kind: 'command' as const,
    argv: [process.execPath, '-e', `if(process.cwd().includes('/integrations/')&&!require('node:fs').existsSync(${JSON.stringify(marker)}))process.exitCode=7;console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['tests']}))`],
    cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] };
  const f = await openDeliveryVertical({ reserveFinalResources: false,
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const projectId = f.fixture.projectId;
    const submit = (operation: string, payload: unknown, expectedRevision?: number, commandId = randomUUID()) => f.core.commandService.submit(f.owner, {
      schemaVersion: 5, commandId, issuedAt: new Date(BINDING_NOW).toISOString(), operation,
      scope: { kind: 'project', projectId }, ...(expectedRevision === undefined ? {} : { expectedRevision }), payload });
    await f.core.workExecution.scan();
    const upstream = f.db.prepare('SELECT status,delivery_status FROM features WHERE id=?').get(f.fixture.featureId);
    expect(upstream).toEqual({ status: 'completed', delivery_status: 'succeeded' });
    // Divergence requires real composition rather than reusing the single parent.
    await writeFile(join(f.fixture.box.repoDirA, 'new-main.txt'), 'independent source change');
    const lock = { lockfileVersion: 3, packages: { '': { devDependencies: { 'fixture-package': '1.0.0' } },
      'node_modules/fixture-package': { version: '1.0.0' } } };
    if (unlimited === 'preparation') {
      await writeFile(join(f.fixture.box.repoDirA, 'package.json'), JSON.stringify({ devDependencies: { 'fixture-package': '1.0.0' } }));
      await writeFile(join(f.fixture.box.repoDirA, 'package-lock.json'), JSON.stringify(lock));
      await writeFile(join(f.fixture.box.repoDirA, '.gitignore'), 'node_modules/\n');
    }
    commitAll(f.fixture.box.repoDirA, 'Advance source baseline');
    const phaseRevision = () => (f.db.prepare("SELECT revision FROM phases WHERE id='phase-1'").get() as { revision: number }).revision;
    const imported = await submit('feature.plan.import', { phaseId: 'phase-1', plan: { schemaVersion: 1,
      feature: { title: 'Dependent feature', description: null, labels: [], sourceRefs: [] },
      tasks: [{ id: 'dependent-task', title: 'Dependent task', acceptance: { criteria: ['done'] },
        requirementsRefs: [{ artifactId: f.fixture.requirementArtifactId }], dependsOn: [] }] } }, phaseRevision());
    expect(imported.status, JSON.stringify(imported)).toBe('completed');
    const featureId = (imported as any).result.feature.id as string;
    expect((await submit('feature.dag.update', { phaseId: 'phase-1', edges: [{ featureId, dependsOnId: f.fixture.featureId }] }, phaseRevision())).status).toBe('completed');
    const feature = f.db.prepare('SELECT revision,plan_digest FROM features WHERE id=?').get(featureId) as { revision: number; plan_digest: string };
    expect((await submit('feature.plan.decide', { featureId, planDigest: feature.plan_digest, decision: 'approve', reason: 'offline regression' }, feature.revision)).status).toBe('completed');
    const budget = { batch: { maxRuns: 1, maxTotalAttempts: 5, maxRuntimeStarts: 5, maxNoProgressRuns: 1, deadlineUtcMs: unlimited ? null : BINDING_NOW + 3600000 }, run: { maxAttemptsPerRun: 5, runTimeLimitMs: unlimited ? null : 3600000 } };
    const preview = await f.core.executionPreview.previewExecution(projectId, { featureIds: [featureId], budget });
    expect(preview.status, JSON.stringify(preview)).toBe('authorization_ready');
    const started = await submit('execution.start', { featureIds: [featureId], budget, previewDigest: preview.previewDigest });
    expect(started.status, JSON.stringify(started)).toBe('accepted');
    await f.core.workExecution.scan();
    const claim = f.db.prepare('SELECT * FROM integration_execution_claims WHERE run_id IN (SELECT id FROM runs WHERE feature_id=?)').get(featureId) as any;
    const op = f.db.prepare('SELECT status,reason_code FROM git_operations WHERE id=?').get(claim.operation_id);
    if (unlimited === 'preparation') {
      expect(claim.verification_result).toBeNull();
      expect(claim.reason).toBe('integration_dependencies_missing');
      expect(op).toEqual({ status: 'pending', reason_code: null });
      const workspace = JSON.parse(claim.intent).worktreePath;
      await mkdir(join(workspace, 'node_modules/fixture-package'), { recursive: true });
      await writeFile(join(workspace, 'node_modules/fixture-package/package.json'), JSON.stringify({ name: 'fixture-package', version: '1.0.0' }));
      await writeFile(join(workspace, 'node_modules/.package-lock.json'), JSON.stringify(lock));
      f.db.prepare("UPDATE integration_execution_claims SET reason='git_budget_exhausted' WHERE operation_id=?").run(claim.operation_id);
    } else {
      expect(claim?.verification_result, JSON.stringify(claim)).toBeTruthy();
      expect(JSON.parse(claim.verification_result)).toMatchObject({ status: 'failed', stopped: true });
      expect(op).toEqual({ status: 'failed', reason_code: 'verification_failed' });
    }
    const before = f.db.prepare('SELECT COUNT(*) AS n FROM attempts').get();
    const observation = f.db.prepare('SELECT observation FROM git_integration_observations WHERE operation_id=? ORDER BY rowid DESC LIMIT 1').get(claim.operation_id) as { observation: string };
    const head = JSON.parse(observation.observation).workspace.currentHead;
    const revision = (f.db.prepare('SELECT revision FROM features WHERE id=?').get(featureId) as { revision: number }).revision;
    const payload = { featureId, runId: claim.run_id, batchId: (started as any).batchId, operationId: claim.operation_id,
      resolution: { expectedHead: head, files: [], retryVerification: true } };
    const context = createSqliteDagIntegrationContext(f.fixture.session, { nowUtcMs: () => BINDING_NOW });
    const owner = { ownerId: claim.owner_id, ownerVersion: claim.owner_version };
    if (unlimited !== 'preparation') {
    context.atomic.transact('test.quarantine-owned-stopped-resources', tx => {
      context.reauthorizeVerification(tx, projectId, claim.operation_id);
      context.resources.quarantineOwnerInTransaction(projectId, owner, 'integration_stop_unconfirmed');
    });
    await expect(submit('git.operation.start', payload, revision)).rejects.toMatchObject({ details: { reason: 'resource_quarantined' } });
    // Fixture-only stopped-owner settlement reproduces the released-lease case.
    context.atomic.transact('test.release-stopped-resources', () => {
      context.resources.releaseOwnerAfterStopInTransaction(projectId, owner);
      expect(context.resources.listOwnerInTransaction(projectId, owner).every(lease => lease.state === 'released')).toBe(true);
    });
    }
    if (unlimited === 'preparation') {
      const commandId = randomUUID();
      const failed = await submit('git.operation.start', payload, revision, commandId);
      expect(failed.status, JSON.stringify(failed)).toBe('completed');
      expect((failed as any).result).toMatchObject({ outcome: 'verification_failed', checkSummary: { total: 1, failed: 1, truncated: false } });
      expect((await submit('git.operation.start', payload, revision, commandId)).replayed).toBe(true);
      const saved = f.db.prepare('SELECT verification_result FROM integration_execution_claims WHERE operation_id=?').get(claim.operation_id) as { verification_result: string };
      expect(JSON.parse(saved.verification_result)).toMatchObject({ status: 'failed', stopped: true });
    }
    await writeFile(marker, 'allow checks');
    const result = await submit('git.operation.start', payload, revision);
    expect(result.status, JSON.stringify(result)).toBe('completed');
    expect((result as any).result.outcome).toBe('resolved');
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual(before);
    expect(f.db.prepare('SELECT status,delivery_status FROM features WHERE id=?').get(f.fixture.featureId)).toEqual(upstream);
    expect(f.db.prepare('SELECT status,reason_code FROM git_operations WHERE id=?').get(claim.operation_id))
      .toEqual(unlimited === 'preparation' ? { status: 'failed', reason_code: 'verification_failed' } : op);
  } finally { await rm(marker, { force: true }); await f.close(); }
}, 240000);
