import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { commitAll, git } from '../../helpers/git-repo.ts';
import { createSqliteDagIntegrationContext } from '../../../packages/core/src/adapters/sqlite/dag-integration-context.ts';

const fault = vi.hoisted(() => ({ loseResponse: false }));
vi.mock('../../../packages/core/src/application/deterministic-integration.ts', async original => {
  const actual = await original<typeof import('../../../packages/core/src/application/deterministic-integration.ts')>();
  return { ...actual, createDeterministicIntegrationService: (...args: Parameters<typeof actual.createDeterministicIntegrationService>) => {
    const service = actual.createDeterministicIntegrationService(...args);
    return { ...service, async start(request: Parameters<typeof service.start>[0]) {
      const result = await service.start(request);
      if (fault.loseResponse) { fault.loseResponse = false; throw new Error('lost integration response'); }
      return result;
    } };
  } };
});

it('recovers a stopped pending integration after lease expiry without adopting source changes or replaying delivered Tasks', async () => {
  let clock = BINDING_NOW;
  const check = { checkKey: 'tests', scope: 'module' as const, kind: 'command' as const,
    argv: [process.execPath, '-e', "console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['tests']}))"],
    cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] };
  const f = await openDeliveryVertical({ reserveFinalResources: false, nowUtcMs: () => clock,
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const projectId = f.fixture.projectId;
    const submit = (operation: string, payload: unknown, expectedRevision?: number) => f.core.commandService.submit(f.owner, {
      schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(clock).toISOString(), operation,
      scope: { kind: 'project', projectId }, ...(expectedRevision === undefined ? {} : { expectedRevision }), payload });
    await f.core.workExecution.scan();
    const upstream = f.db.prepare('SELECT status,delivery_status FROM features WHERE id=?').get(f.fixture.featureId);
    expect(upstream).toEqual({ status: 'completed', delivery_status: 'succeeded' });
    writeFileSync(join(f.fixture.box.repoDirA, 'source-only.txt'), 'independent source commit\n');
    commitAll(f.fixture.box.repoDirA, 'advance source baseline');
    const phaseRevision = () => (f.db.prepare("SELECT revision FROM phases WHERE id='phase-1'").get() as { revision: number }).revision;
    const imported = await submit('feature.plan.import', { phaseId: 'phase-1', plan: { schemaVersion: 1,
      feature: { title: 'Dependent feature', description: null, labels: [], sourceRefs: [] },
      tasks: [{ id: 'dependent-task', title: 'Dependent task', acceptance: { criteria: ['done'] },
        requirementsRefs: [{ artifactId: f.fixture.requirementArtifactId }], dependsOn: [] }] } }, phaseRevision());
    expect(imported.status, JSON.stringify(imported)).toBe('completed');
    const featureId = (imported as any).result.feature.id as string;
    expect((await submit('feature.dag.update', { phaseId: 'phase-1', edges: [{ featureId, dependsOnId: f.fixture.featureId }] }, phaseRevision())).status).toBe('completed');
    const feature = f.db.prepare('SELECT revision,plan_digest FROM features WHERE id=?').get(featureId) as { revision: number; plan_digest: string };
    expect((await submit('feature.plan.decide', { featureId, planDigest: feature.plan_digest, decision: 'approve', reason: 'offline recovery regression' }, feature.revision)).status).toBe('completed');
    const budget = { batch: { maxRuns: 1, maxTotalAttempts: 5, maxRuntimeStarts: 5, maxNoProgressRuns: 1, deadlineUtcMs: null },
      run: { maxAttemptsPerRun: 5, runTimeLimitMs: null } };
    const preview = await f.core.executionPreview.previewExecution(projectId, { featureIds: [featureId], budget });
    const started = await submit('execution.start', { featureIds: [featureId], budget, previewDigest: preview.previewDigest });
    expect(started.status, JSON.stringify(started)).toBe('accepted');
    const runId = (started as any).runId as string;
    fault.loseResponse = true;
    await expect(f.core.dagIntegration.ensure(projectId, runId)).rejects.toThrow('lost integration response');
    const claim = f.db.prepare('SELECT * FROM integration_execution_claims WHERE run_id=?').get(runId) as any;
    expect(claim.verification_started).toBe(0);
    const operation = f.db.prepare('SELECT status,expected_head FROM git_operations WHERE id=?').get(claim.operation_id);
    expect(operation).toMatchObject({ status: 'pending' });
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    writeFileSync(join(f.fixture.box.repoDirA, 'source-only.txt'), 'source advanced again\n');
    commitAll(f.fixture.box.repoDirA, 'advance source while integration is pending');
    const sourceHead = git(['rev-parse', 'HEAD'], f.fixture.box.repoDirA).trim();
    writeFileSync(join(f.fixture.box.repoDirA, 'source-only.txt'), 'uncommitted user work\n');
    clock += 3_600_001;
    const context = createSqliteDagIntegrationContext(f.fixture.session, { nowUtcMs: () => clock });
    const owner = { ownerId: claim.owner_id, ownerVersion: claim.owner_version };
    const leases = () => context.atomic.transact('test.read-leases', () => context.resources.listOwnerInTransaction(projectId, owner));
    expect(leases().some(lease => lease.leaseUntilUtcMs <= clock)).toBe(true);
    const expired = leases();
    f.db.prepare(`INSERT INTO integration_processes(project_id,operation_id,launch_id,process_identity,stopped,created_at)
      VALUES(?,?,?,'{}',0,?)`).run(projectId, claim.operation_id, 'unconfirmed-test-process', clock);
    expect(() => context.atomic.transact('test.reject-unconfirmed', tx => context.reauthorizeStopped(tx, projectId, claim.operation_id)))
      .toThrow(expect.objectContaining({ details: { reason: 'integration_stop_unconfirmed' } }));
    expect(leases()).toEqual(expired);
    f.db.prepare('UPDATE integration_processes SET stopped=1 WHERE launch_id=?').run('unconfirmed-test-process');
    await f.core.dagIntegration.recover();
    expect(leases().filter(lease => lease.state !== 'released').every(lease => lease.state === 'held' && lease.leaseUntilUtcMs > clock)).toBe(true);
    expect(leases().some(lease => lease.state === 'held' && lease.leaseUntilUtcMs > clock)).toBe(true);
    await f.core.dagIntegration.ensure(projectId, runId);
    expect(f.db.prepare('SELECT base_commit FROM run_execution_baselines WHERE run_id=?').get(runId)).toBeTruthy();
    expect(f.db.prepare('SELECT status FROM git_operations WHERE id=?').get(claim.operation_id)).toEqual({ status: 'succeeded' });
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.db.prepare('SELECT status,delivery_status FROM features WHERE id=?').get(f.fixture.featureId)).toEqual(upstream);
    expect(git(['rev-parse', 'HEAD'], f.fixture.box.repoDirA).trim()).toBe(sourceHead);
  } finally { fault.loseResponse = false; await f.close(); }
}, 180000);
