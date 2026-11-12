import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createSqliteFeatureCloseoutContext } from '../../../packages/core/src/adapters/sqlite/feature-closeout-context.ts';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createSqliteDeliveredPredecessorReader } from '../../../packages/core/src/adapters/sqlite/delivered-predecessor.ts';

it.each([false, true])('default assembly finalizes without inventing approval, but respects explicit pending approval=%s', async (pendingApproval) => {
  const check = { checkKey: 'tests', scope: 'task' as const, kind: 'command' as const,
    argv: [process.execPath, '-e', "require('node:assert').equal(require('node:fs').readFileSync('README.md','utf8'),'downstream\\n');console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['tests']}));"],
    cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] };
  let tick = 0;
  const f = await openDeliveryVertical({ reserveFinalResources: false, nowUtcMs: () => BINDING_NOW + ++tick,
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const { projectId, featureId, runId } = f.fixture;
    // Fixture-only terminal setup. Production recovery must use the control API.
    f.db.prepare("UPDATE runs SET status='cancelled' WHERE id=?").run(runId);
    await f.core.workExecution.scan();
    f.db.prepare("UPDATE managed_workspaces SET status='retained' WHERE feature_id=?").run(featureId);
    const tasks = f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all();
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const calls = f.counts().runtimeCalls;
    const workKey = (f.db.prepare('SELECT work_key FROM runs WHERE id=?').get(runId) as { work_key: string }).work_key;
    const receipt = await f.core.commandService.submit(f.owner, { schemaVersion: 5, commandId: randomUUID(),
      issuedAt: new Date(BINDING_NOW).toISOString(), operation: 'execution.retryFinal',
      scope: { kind: 'project', projectId },
      payload: { featureId, historicalRunId: runId, workKey } });
    expect(receipt.status, JSON.stringify(receipt)).toBe('completed');
    if (receipt.status !== 'completed') throw new Error('retry-final rejected');
    const retry = (receipt.result as { runId: string }).runId;
    const scope = JSON.parse((f.db.prepare('SELECT input_snapshot FROM runs WHERE id=?').get(retry) as { input_snapshot: string }).input_snapshot).finalization;
    const item = pendingApproval ? createSqliteAtomicCommandStore(f.fixture.session, { nowUtcMs: () => BINDING_NOW + ++tick })
      .transact('test.finalization.approval', tx => tx.insertTaskApprovalItem({ projectId, featureId, taskId: 't-1',
        kind: 'approval', description: 'Review current finalization scope', responsibleParty: 'owner',
        planDigest: scope.planDigest, codeDigest: scope.codeDigest, artifactRefs: [], createdBy: f.owner.principalId }).record) : null;
    createSqliteFeatureCloseoutContext(f.fixture.session, { resources: f.core.workResources, nowUtcMs: () => BINDING_NOW }).read(projectId, retry);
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
