import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { BINDING_NOW, BINDING_BUDGET } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createSqliteFeatureCloseoutContext } from '../../../packages/core/src/adapters/sqlite/feature-closeout-context.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createSqliteDeliveredPredecessorReader } from '../../../packages/core/src/adapters/sqlite/delivered-predecessor.ts';
import { recoverStoppedFinalizationResources } from '../../../packages/core/src/adapters/finalization.ts';
import { createSqliteFeatureResourceAccess } from '../../../packages/core/src/adapters/sqlite/feature-resources.ts';
import { deriveFeatureDispatchResourceSet } from '../../../packages/core/src/ports/feature-resources.ts';
import { createSqliteArtifactStore } from '../../../packages/core/src/adapters/sqlite/artifact-store.ts';
import { createArtifactFileStore } from '../../../packages/core/src/adapters/fs/artifact-files.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createSqliteFeatureCloseoutLease } from '../../../packages/core/src/adapters/sqlite/feature-closeout-lease.ts';
import { createSqliteFeatureCloseoutStore } from '../../../packages/core/src/adapters/sqlite/feature-closeout-store.ts';
import { recoverHistoricalCloseoutDispatch } from '../../../packages/core/src/adapters/finalization-dispatch-recovery.ts';
import { createArtifactVerifier } from '../../../packages/core/src/application/artifact-verify.ts';
import { createSqliteDispatchRecovery } from '../../../packages/core/src/adapters/sqlite/dispatch-recovery.ts';
import { createArtifactPublisher } from '../../../packages/core/src/application/artifact-publish.ts';
import { createWorkspaceInspector } from '../../../packages/core/src/adapters/fs/workspace-inspector.ts';

it.each(['normal', 'approval', 'policyChanged', 'staleResources', 'nestedStaleResources', 'closeoutResources'])('default assembly finalizes with current approval and preserves historical Tasks: %s', async mode => {
  const pendingApproval = mode === 'approval';
  const check = { checkKey: 'tests', scope: 'task' as const, kind: 'command' as const,
    argv: [process.execPath, '-e', "require('node:assert').equal(require('node:fs').readFileSync('README.md','utf8'),'downstream\\n');console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['tests']}));"],
    cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] };
  let tick = 0;
  const f = await openDeliveryVertical({ reserveFinalResources: false, nowUtcMs: () => BINDING_NOW + ++tick,
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const { projectId, featureId, runId } = f.fixture;
    if (mode === 'closeoutResources') {
      const context = createSqliteFeatureCloseoutContext(f.fixture.session, { resources: f.core.workResources,
        nowUtcMs: () => BINDING_NOW }).read(projectId, runId);
      f.fixture.session.transactWrite('test.settleTaskDispatch', () =>
        createSqliteDispatchRecovery(f.fixture.session).releaseForRun(runId, BINDING_NOW));
      createSqliteFeatureCloseoutStore(f.fixture.session).admit(context.key, 'previous-closeout-owner', 0);
      await createSqliteFeatureCloseoutLease(f.fixture.session, { ownerId: 'previous-closeout-owner',
        hostInstanceId: 'previous-host', nowUtcMs: () => BINDING_NOW, heartbeatMs: 0 }).run(context.key, async () => {});
    }
    if (mode === 'policyChanged' || mode === 'staleResources') {
      const settings = f.db.prepare('SELECT revision FROM project_settings WHERE project_id=?').get(projectId) as { revision: number };
      const payload = JSON.parse((f.db.prepare('SELECT payload FROM project_settings WHERE project_id=?').get(projectId) as { payload: string }).payload);
      payload.policies.verification.checkDefinitions[0].argv.push('policy-v2');
      expect((await f.submit('settings.project.update', payload, settings.revision)).status).toBe('completed');
      const feature = f.db.prepare('SELECT revision,plan_digest FROM features WHERE id=?').get(featureId) as { revision: number; plan_digest: string };
      expect((await f.submit('feature.plan.decide', { featureId, planDigest: feature.plan_digest,
        decision: 'approve', reason: 'Explicitly approve corrected finalization checks' }, feature.revision)).status).toBe('completed');
    }
    // Fixture-only terminal setup. Production recovery must use the control API.
    f.db.prepare("UPDATE runs SET status='cancelled' WHERE id=?").run(runId);
    if (mode !== 'closeoutResources') await f.core.workExecution.scan();
    f.db.prepare("UPDATE managed_workspaces SET status='retained' WHERE feature_id=?").run(featureId);
    const tasks = f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all();
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const calls = f.counts().runtimeCalls;
    const workKey = (f.db.prepare('SELECT work_key FROM runs WHERE id=?').get(runId) as { work_key: string }).work_key;
    if (mode === 'staleResources' || mode === 'nestedStaleResources' || mode === 'closeoutResources') {
      const workspace = f.db.prepare('SELECT canonical_path FROM managed_workspaces WHERE feature_id=?').get(featureId) as { canonical_path: string };
      const batch = f.db.prepare("SELECT id FROM verification_batches WHERE task_id='t-1' AND operation<>'FeatureVerification.full' ORDER BY created_at DESC LIMIT 1").get() as { id: string };
      const probe = await createCommandProcessAdapter().start({ argv: ['/usr/bin/true'], cwd: workspace.canonical_path,
        environment: {}, timeoutMs: 5000, maxInputBytes: 65536, maxOutputBytes: 1024 }, async identity => {
        f.db.prepare('INSERT INTO verification_processes(batch_id,check_key,process_identity) VALUES (?,?,?)')
          .run(batch.id, 'tests', JSON.stringify(identity));
        return { launchId: identity.launchId };
      });
      for await (const _chunk of probe.output) { /* drain the bounded real probe */ }
      expect((await probe.result).stop.confirmed).toBe(true);
    }
    const receipt = await f.core.commandService.submit(f.owner, { schemaVersion: 5, commandId: randomUUID(),
      issuedAt: new Date(BINDING_NOW).toISOString(), operation: 'execution.retryFinal',
      scope: { kind: 'project', projectId },
      payload: { featureId, historicalRunId: runId, workKey } });
    expect(receipt.status, JSON.stringify(receipt)).toBe('completed');
    if (receipt.status !== 'completed') throw new Error('retry-final rejected');
    let retry = (receipt.result as { runId: string }).runId;
    if (mode === 'nestedStaleResources') {
      f.db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(retry);
      expect((await f.submit('execution.budget.revise', { batchId: f.executionBatchId,
        budget: { ...BINDING_BUDGET, batch: { ...BINDING_BUDGET.batch, maxRuns: 3 } },
        reason: 'Allow a second model-free finalization retry' }, 1)).status).toBe('completed');
      const next = await f.core.commandService.submit(f.owner, { schemaVersion: 5, commandId: randomUUID(),
        issuedAt: new Date(BINDING_NOW).toISOString(), operation: 'execution.retryFinal',
        scope: { kind: 'project', projectId }, payload: { featureId, historicalRunId: retry, workKey } });
      expect(next.status, JSON.stringify(next)).toBe('completed');
      if (next.status !== 'completed') throw new Error('nested retry-final rejected');
      retry = (next.result as { runId: string }).runId;
    }
    const scope = JSON.parse((f.db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(retry) as { input_snapshot: string }).input_snapshot).finalization;
    const item = pendingApproval ? createSqliteAtomicCommandStore(f.fixture.session, { nowUtcMs: () => BINDING_NOW + ++tick })
      .transact('test.finalization.approval', tx => tx.insertTaskApprovalItem({ projectId, featureId, taskId: 't-1',
        kind: 'approval', description: 'Review current finalization scope', responsibleParty: 'owner',
        planDigest: scope.planDigest, codeDigest: scope.codeDigest, artifactRefs: [], createdBy: f.owner.principalId }).record) : null;
    const context = createSqliteFeatureCloseoutContext(f.fixture.session, { resources: f.core.workResources, nowUtcMs: () => BINDING_NOW }).read(projectId, retry);
    if (mode === 'closeoutResources') {
      const leases = () => f.db.prepare('SELECT * FROM feature_resource_leases ORDER BY id').all();
      const before = leases();
      await expect(recoverHistoricalCloseoutDispatch({ session: f.fixture.session, resources: f.core.workResources,
        processes: { recoverStop: async () => ({ confirmed: false }) } as never,
        publisher: { publishArtifact: async () => { throw new Error('must not publish without stop proof'); } } as never,
        inspectorFor: async () => { throw new Error('must not inspect without stop proof'); }, nowUtcMs: () => BINDING_NOW }, context,
      createArtifactVerifier({ artifacts: f.core.artifactStore, files: f.core.artifactFileStore, limits: { maxReadBytes: 16000000 } }), () => {}))
        .rejects.toThrow('closeout_recovery_stop_unconfirmed');
      expect(leases()).toEqual(before);
      await recoverStoppedFinalizationResources({ session: f.fixture.session, resources: f.core.workResources,
        artifacts: f.core.artifactStore, files: f.core.artifactFileStore, processes: createCommandProcessAdapter(),
        publisher: createArtifactPublisher({ artifacts: f.core.artifactStore, files: f.core.artifactFileStore,
          limits: { maxSizeBytes: 2000000, timeoutMs: 60000 } }),
        inspectorFor: async () => createWorkspaceInspector({ authorizedRoots: [f.fixture.box.root],
          confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) }), nowUtcMs: () => BINDING_NOW });
      expect(leases()).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'released' })]));
      const afterRecovery = leases();
      await recoverHistoricalCloseoutDispatch({ session: f.fixture.session, resources: f.core.workResources,
        processes: {} as never, publisher: {} as never, inspectorFor: async () => { throw new Error('already recovered'); } },
      context, {} as never, () => {});
      expect(leases()).toEqual(afterRecovery);
    }
    if (mode === 'staleResources' || mode === 'nestedStaleResources') {
      const resources = createSqliteFeatureResourceAccess(f.fixture.session, { nowUtcMs: () => BINDING_NOW });
      const owner = { ownerId: 'finalization-previous-host', ownerVersion: 1 };
      f.fixture.session.transactWrite('test.seedOldFinalization', () => {
        resources.acquireInTransaction({ resourceSet: deriveFeatureDispatchResourceSet({ projectId,
          featureId, purpose: 'code', batch: context.batch }), owner, leaseUntilUtcMs: BINDING_NOW + 60000 });
        resources.quarantineOwnerInTransaction(projectId, owner, { code: 'lease_expired_unverified' });
      });
      const recovery = { session: f.fixture.session, resources: f.core.workResources,
        artifacts: createSqliteArtifactStore(f.fixture.session), files: createArtifactFileStore({ dataRoot: f.fixture.box.dataRoot }),
        processes: createCommandProcessAdapter(), nowUtcMs: () => BINDING_NOW };
      const leases = () => f.db.prepare("SELECT * FROM feature_resource_leases WHERE owner_id=?").all(owner.ownerId);
      const before = leases();
      await expect(recoverStoppedFinalizationResources({ ...recovery,
        processes: { ...recovery.processes, recoverStop: async () => ({ confirmed: false }) } }))
        .rejects.toThrow('finalization_recovery_stop_unconfirmed');
      expect(leases()).toEqual(before);
      expect(await recoverStoppedFinalizationResources(recovery)).toBe(1);
      expect(await recoverStoppedFinalizationResources(recovery)).toBe(0);
      expect(leases()).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'released' })]));
    }
    const scan = await f.core.workExecution.scan();
    await f.core.workExecution.scan();
    expect(f.db.prepare('SELECT status,reason FROM runs WHERE id=?').get(retry), JSON.stringify(scan))
      .toMatchObject(pendingApproval ? { status: 'paused', reason: expect.stringMatching(/approval/) }
        : { status: 'succeeded', reason: 'feature_finalized' });
    expect(f.db.prepare("SELECT status FROM verification_batches WHERE operation='FinalizationVerification.task'").all())
      .toEqual(expect.arrayContaining([{ status: 'passed' }]));
    expect(f.db.prepare("SELECT status FROM verification_batches WHERE operation='FeatureVerification.full'").get())
      .toEqual({ status: 'passed' });
    expect(f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all()).toEqual(tasks);
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.counts().runtimeCalls).toBe(calls);
    expect(f.db.prepare("SELECT count(*) AS n FROM feature_resource_leases WHERE state IN ('held','quarantined')").get()).toEqual({ n: 0 });
    if (item) {
    expect((await f.submit('task.approval.approve', { taskId: 't-1', itemId: item.id,
      planDigest: scope.planDigest, codeDigest: scope.codeDigest, artifactRefs: [], reason: 'Approved verified scope' }, item.revision)).status).toBe('completed');
    const checksBeforeResume = f.db.prepare('SELECT count(*) AS n FROM verification_batches').get();
    const revision = (f.db.prepare('SELECT revision FROM runs WHERE id=?').get(retry) as { revision: number }).revision;
    const resumed = await f.submit('execution.resume', { runId: retry, batchId: null }, revision);
    expect(resumed.status, JSON.stringify(resumed)).toBe('completed');
    await f.core.workExecution.scan();
    await f.core.workExecution.scan();
    expect(f.db.prepare('SELECT status FROM runs WHERE id=?').get(retry), JSON.stringify(f.db.prepare('SELECT status,reason FROM runs WHERE id=?').get(retry)))
      .toEqual({ status: 'succeeded' });
    expect(f.db.prepare('SELECT count(*) AS n FROM verification_batches').get()).toEqual(checksBeforeResume);
    }
    expect(f.db.prepare('SELECT status,delivery_status FROM features WHERE id=?').get(featureId))
      .toEqual({ status: 'completed', delivery_status: 'succeeded' });
    const reader = createSqliteDeliveredPredecessorReader(f.fixture.session);
    const delivered = createSqliteAtomicCommandStore(f.fixture.session).transact('test.predecessor', tx =>
      reader.readInTransaction(tx, projectId, featureId, tx.getRepositoryBinding(projectId)));
    expect(delivered.run.id).toBe(retry);
    expect(delivered.operation.actualCommit).toBeTruthy();
    expect(delivered.operation.intent.runId).toBe(runId);
    expect(delivered.run.id).not.toBe(delivered.operation.intent.runId);
    const atomic = createSqliteAtomicCommandStore(f.fixture.session);
    for (const change of [{ status: 'running' }, { featureId: 'other-feature' }, { batchId: 'other-batch' }, { projectId: 'other-project' }]) {
      expect(() => atomic.transact('test.invalidLineage', tx => reader.readInTransaction({ ...tx,
        getExecutionRun: (p, id) => {
          const record = tx.getExecutionRun(p, id);
          return id === runId ? { ...record, ...change } as typeof record : record;
        } }, projectId, featureId, tx.getRepositoryBinding(projectId)))).toThrow(expect.objectContaining({
          details: { reason: 'delivery_not_current' },
        }));
    }
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.counts().runtimeCalls).toBe(calls);
  } finally { await f.close(); }
}, 120000);
