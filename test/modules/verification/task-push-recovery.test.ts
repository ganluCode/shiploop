import { expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';
import { chmodSync, writeFileSync, unlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';

const legacy = vi.hoisted(() => ({ enabled: false }));
vi.mock('../../../packages/core/src/application/node-task-verification.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../packages/core/src/application/node-task-verification.ts')>();
  return { ...actual, createNodeTaskVerificationExecutor(...args: Parameters<typeof actual.createNodeTaskVerificationExecutor>) {
    const executor = actual.createNodeTaskVerificationExecutor(...args);
    return { ...executor, start(input: Parameters<typeof executor.start>[0]) {
      return executor.start(legacy.enabled && input.operation === 'TaskVerification.local'
        ? { ...input, environmentSummary: {} } : input);
    } };
  } };
});

it.each([false, true])('explicit resume finishes a stopped Task push after restart (legacy environment=%s) without another Runtime', async legacyEnvironment => {
  legacy.enabled = legacyEnvironment;
  const fixture = await openBindingFixture({ confirmProjectProfile: true,
    verificationPolicy: { checkDefinitions: [{ checkKey: 'local', scope: 'task', kind: 'command',
      argv: [process.execPath, '-e', "console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['local']}))"],
      cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] }],
    fullFallback: { checkRefs: ['local'] }, featureChecks: ['local'] },
    deliveryPolicy: { commitMode: 'task_and_feature', auto_push: true, push_remote: 'origin',
      gitIdentity: { name: 'Verified User', email: 'verified@example.test', confirmed: true } },
  });
  const remote = join(fixture.box.root, 'remote.git');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(fixture.box.root, 'init', '--bare', remote);
  git(fixture.box.repoDirA, 'remote', 'add', 'origin', remote);
  const hook = join(remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755);
  const options = { dataRoot: fixture.box.dataRoot, nowUtcMs: () => BINDING_NOW,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    workRuntimeFactory: createFakeWorkRuntimeFactory({ providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 }),
      toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1 as const, steps: [
        { op: 'write_file' as const, path: 'README.md', content: 'verified work\n' },
        { op: 'tool_command' as const, name: 'probe' },
        { op: 'message' as const, role: 'assistant' as const, text: 'done' },
      ] } }),
  };
  let core = await openCoreApplication(options);
  const db = fixture.session.database;
  try {
    await core.executionDebug.configure({ enabled: true, projectId: fixture.projectId });
    await core.workExecution.scan();
    await expect.poll(() => db.prepare('SELECT status,reason FROM runs WHERE id=?').get(fixture.runId),
      { timeout: 60000 }).toMatchObject({ status: 'paused', reason: 'auto_push_push_git_failed' });
    const attempt = db.prepare("SELECT id,owner_id,host_instance_id,execution_version FROM attempts WHERE status='verifying'").get() as Record<string, unknown>;
    const starts = db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get();
    const commit = db.prepare("SELECT actual_commit FROM git_operations WHERE operation_type='task_commit'").get();
    const taskVersion = db.prepare("SELECT execution_version FROM tasks WHERE id='t-1'").get();
    await core.workExecution.close(); core.close();
    core = await openCoreApplication({ ...options, workStartupRecoveryRequired: true });
    await core.workExecution.recover();
    expect(db.prepare('SELECT id,owner_id,host_instance_id,execution_version FROM attempts WHERE id=?').get(attempt.id)).toEqual(attempt);
    expect(db.prepare("SELECT execution_version FROM tasks WHERE id='t-1'").get()).toEqual(taskVersion);
    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get('t-1')).toEqual({ status: 'running' });
    // A wrong revision must not even attempt the remote write.
    const stale = await core.executionResume.prepareExecutionResume(fixture.projectId, { runId: fixture.runId, batchId: null }, 9999);
    expect(stale).toMatchObject({ kind: 'not_resumable', reason: 'stale_revision' });
    expect(db.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'unknown' });
    const beforeRetry = db.prepare('SELECT revision FROM runs WHERE id=?').get(fixture.runId) as { revision: number };
    await core.executionResume.prepareExecutionResume(fixture.projectId, { runId: fixture.runId, batchId: null }, beforeRetry.revision);
    expect(db.prepare("SELECT status FROM tasks WHERE id='t-1'").get()).toEqual({ status: 'running' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases').get()).toEqual({ n: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
    const workspace = db.prepare('SELECT canonical_path FROM managed_workspaces').get() as { canonical_path: string };
    const readme = join(workspace.canonical_path, 'README.md');
    const saved = readFileSync(readme);
    try {
      writeFileSync(readme, 'changed after verification\n');
      await core.executionResume.prepareExecutionResume(fixture.projectId, { runId: fixture.runId, batchId: null }, beforeRetry.revision);
      expect(db.prepare("SELECT status FROM tasks WHERE id='t-1'").get()).toEqual({ status: 'running' });
      expect(db.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'unknown' });
    } finally { writeFileSync(readme, saved); }
    unlinkSync(hook);
    const row = db.prepare('SELECT revision FROM runs WHERE id=?').get(fixture.runId) as { revision: number };
    const recoveryCommand = { schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(BINDING_NOW).toISOString(),
      operation: 'execution.resume', scope: { kind: 'project', projectId: fixture.projectId }, expectedRevision: row.revision,
      payload: { runId: fixture.runId, batchId: null, recoveryOnly: true } };
    const prepared = await core.commandService.submit(createLocalOwnerPrincipal(), recoveryCommand);
    await core.executionDebug.flush();
    let debug = await core.executionDebug.read({ runId: fixture.runId, limit: 200 });
    const records = [...debug.records];
    for (let i = 0; debug.truncated && i < 20; i++) {
      debug = await core.executionDebug.read({ runId: fixture.runId, after: debug.cursor, limit: 200 });
      records.push(...debug.records);
    }
    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get('t-1'), JSON.stringify({ prepared,
      errors: records.filter(row => row.error) })).toEqual({ status: 'passed' });
    expect(db.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'succeeded' });
    expect(prepared).toMatchObject({ status: 'completed', result: { resumed: false, recoveryOnly: true, runIds: [] } });
    expect(db.prepare('SELECT status FROM runs WHERE id=?').get(fixture.runId)).toEqual({ status: 'paused' });
    expect(await core.commandService.submit(createLocalOwnerPrincipal(), recoveryCommand)).toMatchObject({ status: 'completed', replayed: true });
    const current = db.prepare('SELECT revision FROM runs WHERE id=?').get(fixture.runId) as { revision: number };
    expect(await core.commandService.submit(createLocalOwnerPrincipal(), {
      ...recoveryCommand, commandId: randomUUID(), expectedRevision: current.revision,
    })).toMatchObject({ status: 'rejected', error: { details: { reason: 'not_resumable' } } });
    expect(db.prepare("SELECT actual_commit FROM git_operations WHERE operation_type='task_commit'").get()).toEqual(commit);
    expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
    expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({ n: 1 });
    await core.executionResume.prepareExecutionResume(fixture.projectId, { runId: fixture.runId, batchId: null }, row.revision);
    expect(db.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({ n: 1 });
    if (legacyEnvironment) expect(db.prepare("SELECT COUNT(*) AS n FROM verification_batches WHERE operation='TaskPush.revalidate'").get()).toEqual({ n: 2 });
  } finally { await core.workExecution.close(); core.close(); fixture.close(); }
}, 90000);
