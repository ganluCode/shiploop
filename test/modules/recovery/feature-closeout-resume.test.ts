import { randomUUID } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { git } from '../../helpers/git-repo.ts';
import { openDeliveryVertical } from '../../helpers/p03-8/delivery-vertical.ts';
import { BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { createSqliteFeatureCloseoutContext } from '../../../packages/core/src/adapters/sqlite/feature-closeout-context.ts';
import { createSqliteFeatureCloseoutStore } from '../../../packages/core/src/adapters/sqlite/feature-closeout-store.ts';

const check = { checkKey: 'tests', scope: 'task' as const, kind: 'command' as const,
    argv: [process.execPath, '-e', "console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['tests']}));"],
    cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] };

it.each([false, true])('reconciles unknown verification only with unchanged authorization, changed=%s', async changed => {
  const f = await openDeliveryVertical({ reserveFinalResources: false,
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const { projectId, runId, session } = f.fixture;
    const context = createSqliteFeatureCloseoutContext(session, { resources: f.core.workResources, nowUtcMs: () => BINDING_NOW }).read(projectId, runId);
    const store = createSqliteFeatureCloseoutStore(session);
    store.transition(store.transition(store.admit({ ...context.key, inputDigest: changed ? 'f'.repeat(64) : context.key.inputDigest }, 'prior-host-owner', 0), { stage: 'verifying' }),
      { stage: 'reconcile_required', reason: 'verification_outcome_unknown' });
    f.db.prepare("UPDATE runs SET status='paused',reason='verification_outcome_unknown',revision=revision+1 WHERE id=?").run(runId);
    f.db.prepare("UPDATE execution_slot_claims SET state='quarantined',reason='stop_unconfirmed' WHERE run_id=?").run(runId);
    f.db.prepare("UPDATE run_dispatch_claims SET state='quarantined',reason='stop_unconfirmed',settled_at=MAX(updated_at,acquired_at) WHERE run_id=?").run(runId);
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const tasks = f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all();
    const budget = f.db.prepare('SELECT attempts_created,runtime_starts,runs_created FROM execution_batches').all();
    const calls = f.counts().runtimeCalls;
    const revision = (f.db.prepare('SELECT revision FROM runs WHERE id=?').get(runId) as { revision: number }).revision;
    const commandId = randomUUID();
    await f.core.executionDebug.configure({ enabled: true, projectId });
    const receipt = await f.core.executionDebug.run({ projectId, runId }, () =>
      f.submit('execution.resume', { runId, batchId: null }, revision, commandId));
    await f.core.executionDebug.flush();
    if (changed) {
      expect(receipt.status).not.toBe('completed');
      expect(store.read(projectId, runId)).toMatchObject({ stage: 'reconcile_required' });
      expect(f.db.prepare('SELECT state FROM run_dispatch_claims WHERE run_id=?').get(runId)).toEqual({ state: 'quarantined' });
    } else {
      const diagnostics = (await f.core.executionDebug.read({ runId, limit: 100 })).records.filter(r => r.event === 'resume.recovery.failure');
      expect(receipt.status, JSON.stringify({ receipt, diagnostics, ledger: store.read(projectId, runId) })).toBe('completed');
      expect(store.read(projectId, runId)).toMatchObject({ owner: 'prior-host-owner', repairCount: 0 });
      expect(await f.submit('execution.resume', { runId, batchId: null }, revision, commandId)).toMatchObject({ status: 'completed', replayed: true });
      await f.core.workExecution.scan();
      await expect.poll(() => store.read(projectId, runId), { timeout: 30000 }).toMatchObject({ stage: 'completed' });
      expect(f.db.prepare('SELECT status FROM runs WHERE id=?').get(runId)).toEqual({ status: 'succeeded' });
    }
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all()).toEqual(tasks);
    expect(f.db.prepare('SELECT attempts_created,runtime_starts,runs_created FROM execution_batches').all()).toEqual(budget);
    expect(f.counts().runtimeCalls).toBe(calls);
  } finally { await f.close(); }
}, 90000);
it('resumes blocked closeout with its original ledger owner without repeating coding', async () => {
  const f = await openDeliveryVertical({ reserveFinalResources: false,
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const { projectId, runId, session } = f.fixture;
    const context = createSqliteFeatureCloseoutContext(session, { resources: f.core.workResources, nowUtcMs: () => BINDING_NOW }).read(projectId, runId);
    const store = createSqliteFeatureCloseoutStore(session);
    const admitted = store.admit(context.key, 'prior-host-owner', 0);
    const verifying = store.transition(admitted, { stage: 'verifying' });
    store.transition(verifying, { stage: 'blocked', reason: 'feature_stop_unconfirmed' });
    const revision = () => (f.db.prepare('SELECT revision FROM runs WHERE id=?').get(runId) as { revision: number }).revision;
    expect((await f.submit('execution.pause', { runId, batchId: null }, revision())).status).toBe('completed');
    const tasks = f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all();
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const calls = f.counts().runtimeCalls;
    const commandId = randomUUID();
    const expectedRevision = revision();
    const resume = () => f.submit('execution.resume', { runId, batchId: null }, expectedRevision, commandId);
    const receipt = await resume();
    expect(receipt.status, JSON.stringify(receipt)).toBe('completed');
    expect(store.read(projectId, runId)).toMatchObject({ stage: 'pending', owner: 'prior-host-owner', repairCount: 0, maxRepairs: 0 });
    expect(await resume()).toMatchObject({ status: 'completed', replayed: true });
    await f.core.workExecution.scan();
    expect(f.db.prepare('SELECT status,reason FROM runs WHERE id=?').get(runId)).toMatchObject({ status: 'succeeded' });
    expect(store.read(projectId, runId)).toMatchObject({ stage: 'completed', owner: 'prior-host-owner' });
    expect(f.db.prepare('SELECT status,delivery_status FROM features WHERE id=?').get(f.fixture.featureId))
      .toEqual({ status: 'completed', delivery_status: 'succeeded' });
    expect(f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all()).toEqual(tasks);
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.counts().runtimeCalls).toBe(calls);
  } finally { await f.close(); }
}, 90000);

it('reverifies a stopped repair after explicit resume while retaining repair history and passed Tasks', async () => {
  const f = await openDeliveryVertical({ reserveFinalResources: false,
    featureAutoFixPolicy: { enabled: true, strategy: { runtime: 'fake', provider: 'test-provider', model: 'fake-model' } },
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const { projectId, runId, session } = f.fixture;
    const context = createSqliteFeatureCloseoutContext(session, { resources: f.core.workResources, nowUtcMs: () => BINDING_NOW }).read(projectId, runId);
    const store = createSqliteFeatureCloseoutStore(session);
    const verifying = store.transition(store.admit(context.key, 'prior-host-owner', 3), { stage: 'verifying' });
    const repairing = store.transition(verifying, { stage: 'repairing' });
    store.transition(repairing, { stage: 'reconcile_required', reason: 'repair_outcome_unknown' });
    f.db.prepare(`INSERT INTO feature_repair_attempts
      (id,project_id,run_id,ordinal,strategy,input_digest,status,token_limit,deadline,stop_confirmed)
      VALUES (?,?,?,1,?,?,'interrupted',1000,?,1)`)
      .run(`${runId}:1`, projectId, runId, JSON.stringify({ runtime: 'fake', provider: 'test-provider', model: 'fake-model' }), context.key.inputDigest, BINDING_NOW + 60000);
    const revision = () => (f.db.prepare('SELECT revision FROM runs WHERE id=?').get(runId) as { revision: number }).revision;
    expect((await f.submit('execution.pause', { runId, batchId: null }, revision())).status).toBe('completed');
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const repairs = f.db.prepare('SELECT * FROM feature_repair_attempts').all();
    const calls = f.counts().runtimeCalls;
    const commandId = randomUUID(), expectedRevision = revision();
    const resume = () => f.submit('execution.resume', { runId, batchId: null }, expectedRevision, commandId);
    const receipt = await resume();
    expect(receipt.status, JSON.stringify(receipt)).toBe('completed');
    expect(store.read(projectId, runId)).toMatchObject({ stage: 'pending', owner: 'prior-host-owner', repairCount: 1, maxRepairs: 3 });
    expect(await resume()).toMatchObject({ status: 'completed', replayed: true });
    await f.core.workExecution.scan();
    expect(f.db.prepare('SELECT status FROM runs WHERE id=?').get(runId)).toEqual({ status: 'succeeded' });
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.db.prepare('SELECT * FROM feature_repair_attempts').all()).toEqual(repairs);
    expect(f.counts().runtimeCalls).toBe(calls);
  } finally { await f.close(); }
}, 90000);

it.each([true, false])('recovers failed Feature repair only after confirmed stop, stopped=%s', async stopped => {
  const f = await openDeliveryVertical({ reserveFinalResources: false,
    featureAutoFixPolicy: { enabled: true, strategy: { runtime: 'fake', provider: 'test-provider', model: 'fake-model' } },
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const { projectId, runId, session } = f.fixture;
    const context = createSqliteFeatureCloseoutContext(session, { resources: f.core.workResources, nowUtcMs: () => BINDING_NOW }).read(projectId, runId);
    const store = createSqliteFeatureCloseoutStore(session);
    const repairing = store.transition(store.transition(store.admit(context.key, 'prior-host-owner', 3), { stage: 'verifying' }), { stage: 'repairing' });
    store.transition(repairing, { stage: 'failed', reason: 'repair_failed' });
    f.db.prepare(`INSERT INTO feature_repair_attempts
      (id,project_id,run_id,ordinal,strategy,input_digest,status,token_limit,deadline,stop_confirmed)
      VALUES (?,?,?,1,?,?,'failed',1000,?,?)`).run(`${runId}:1`, projectId, runId,
        JSON.stringify({ runtime: 'fake', provider: 'test-provider', model: 'fake-model' }), context.key.inputDigest, BINDING_NOW + 60000, stopped ? 1 : 0);
    f.db.prepare("UPDATE runs SET status='failed',reason='repair_failed',ended_at=?,revision=revision+1 WHERE id=?").run(BINDING_NOW, runId);
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const tasks = f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all();
    const budget = f.db.prepare('SELECT attempts_created,runtime_starts,runs_created FROM execution_batches').all();
    const repairs = f.db.prepare('SELECT * FROM feature_repair_attempts').all();
    const calls = f.counts().runtimeCalls;
    const revision = (f.db.prepare('SELECT revision FROM runs WHERE id=?').get(runId) as { revision: number }).revision;
    const receipt = await f.submit('execution.resume', { runId, batchId: null }, revision);
    if (!stopped) {
      expect(receipt.status).toBe('rejected');
      expect(store.read(projectId, runId)).toMatchObject({ stage: 'failed', reason: 'repair_failed' });
      expect(f.db.prepare('SELECT status FROM runs WHERE id=?').get(runId)).toEqual({ status: 'failed' });
    } else {
      expect(receipt.status, JSON.stringify(receipt)).toBe('completed');
      expect(store.read(projectId, runId)).toMatchObject({ stage: 'pending', repairCount: 1, maxRepairs: 3 });
      expect(f.db.prepare('SELECT ended_at FROM runs WHERE id=?').get(runId)).toEqual({ ended_at: null });
      const recovery = f.db.prepare("SELECT payload FROM state_events WHERE aggregate_id=? AND event_type='execution.run.resumed' ORDER BY aggregate_revision DESC LIMIT 1")
        .get(runId) as { payload: string };
      expect(JSON.parse(recovery.payload)).toMatchObject({ resumed: true,
        recovery: { kind: 'feature_repair_failed', priorRevision: revision, priorEndedAt: BINDING_NOW } });
      await f.core.workExecution.scan();
      await expect.poll(() => store.read(projectId, runId), { timeout: 30000 }).toMatchObject({ stage: 'completed' });
      expect(f.db.prepare('SELECT status,ended_at FROM runs WHERE id=?').get(runId)).toMatchObject({ status: 'succeeded' });
    }
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.db.prepare('SELECT id,status,execution_version FROM tasks ORDER BY id').all()).toEqual(tasks);
    expect(f.db.prepare('SELECT attempts_created,runtime_starts,runs_created FROM execution_batches').all()).toEqual(budget);
    expect(f.db.prepare('SELECT * FROM feature_repair_attempts').all()).toEqual(repairs);
    expect(f.counts().runtimeCalls).toBe(calls);
  } finally { await f.close(); }
}, 90000);

it.each(['commit', 'push'] as const)('resumes a rejected Feature %s using the original verification', async (boundary) => {
  const f = await openDeliveryVertical({ reserveFinalResources: false, featurePushRemote: true, finalChanges: true,
    verificationPolicy: { checkDefinitions: [check], fullFallback: { checkRefs: ['tests'] }, featureChecks: ['tests'] } });
  try {
    const { projectId, runId, session } = f.fixture;
    const remote = join(f.fixture.box.root, 'delivery-remote.git');
    const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], f.root).trim();
    const hook = boundary === 'commit' ? join(commonDir, 'hooks', 'pre-commit') : join(remote, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const ledger = createSqliteFeatureCloseoutStore(session);
    const run = () => f.db.prepare('SELECT status,reason,revision FROM runs WHERE id=?').get(runId) as {
      status: string; reason: string; revision: number;
    };
    await f.core.workExecution.scan();
    expect(run()).toMatchObject({ status: 'paused', reason: boundary === 'commit' ? 'feature_commit_retry_required' : 'auto_push_retry_required' });
    const failed = ledger.read(projectId, runId);
    expect(failed).toMatchObject({ stage: 'blocked', evidenceRef: expect.any(String) });
    const commit = f.head();
    const branch = git(['branch', '--show-current'], f.root).trim();
    if (boundary === 'push') expect(git(['ls-remote', remote, `refs/heads/${branch}`], f.root)).not.toContain(commit);
    const operations = () => f.db.prepare(`SELECT id,status FROM git_operations
      WHERE run_id=? AND operation_type='feature_final_commit' ORDER BY rowid`).all(runId);
    const originalOperations = operations();
    expect(originalOperations).toEqual([{ id: expect.any(String), status: boundary === 'commit' ? 'failed' : 'succeeded' }]);
    const attempts = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    const runtimeCalls = f.counts().runtimeCalls;
    const expectedRevision = run().revision;
    const id = randomUUID();
    const resume = () => f.submit('execution.resume', { runId, batchId: null }, expectedRevision, id);
    unlinkSync(hook);
    const receipt = await resume();
    expect(receipt.status, JSON.stringify(receipt)).toBe('completed');
    expect(await resume()).toMatchObject({ status: 'completed', replayed: true });
    await f.core.workExecution.scan();
    expect(run()).toMatchObject({ status: 'succeeded' });
    expect(ledger.read(projectId, runId)).toMatchObject({ stage: 'completed', evidenceRef: failed?.evidenceRef });
    if (boundary === 'commit') {
      expect(git(['rev-parse', 'HEAD^'], f.root).trim()).toBe(commit);
      expect(operations()).toEqual([...originalOperations, { id: expect.any(String), status: 'succeeded' }]);
    } else {
      expect(f.head()).toBe(commit);
      expect(operations()).toEqual(originalOperations);
    }
    expect(git(['rev-parse', `refs/heads/${branch}`], remote).trim()).toBe(f.head());
    expect(f.db.prepare('SELECT * FROM attempts ORDER BY id').all()).toEqual(attempts);
    expect(f.counts().runtimeCalls).toBe(runtimeCalls);
  } finally { await f.close(); }
}, 90000);
