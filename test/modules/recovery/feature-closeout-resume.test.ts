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
