import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { openBindingFixture, BINDING_NOW } from '../../helpers/p03-6/input-binding-fixture.ts';
import { openCoreApplication } from '../../../packages/core/src/adapters/composition.ts';
import { createFakeWorkRuntimeFactory } from '../../../packages/core/src/adapters/testing.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../packages/core/src/ports/runtime-capabilities.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createLocalOwnerPrincipal } from '../../../packages/core/src/ports/authorization.ts';

const fault = vi.hoisted(() => ({ commit: true, index: false, renew: undefined as (() => void) | undefined }));
vi.mock('../../../packages/core/src/application/work-resource-stop.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../packages/core/src/application/work-resource-stop.ts')>();
  return { ...actual, createWorkResourceStopVerifier(...args: Parameters<typeof actual.createWorkResourceStopVerifier>) {
    const verifier = actual.createWorkResourceStopVerifier(...args);
    return { ...verifier, async verify(...input: Parameters<typeof verifier.verify>) {
      const token = await verifier.verify(...input);
      const renew = fault.renew;
      fault.renew = undefined;
      if (token) renew?.();
      return token;
    } };
  } };
});
vi.mock('../../../packages/core/src/adapters/sqlite/task-commit.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../packages/core/src/adapters/sqlite/task-commit.ts')>();
  return { ...actual, createSqliteTaskCommitter(...args: Parameters<typeof actual.createSqliteTaskCommitter>) {
    const commit = actual.createSqliteTaskCommitter(...args);
    return async (input: Parameters<typeof commit>[0]) => {
      if (fault.commit) {
        const { GitCommitProcessError } = await import('../../../packages/core/src/ports/controlled-git-commit.ts');
        throw new GitCommitProcessError('git_failed', true, 128);
      }
      return commit(input);
    };
  } };
});

vi.mock('../../../packages/core/src/adapters/fs/git-commit-driver.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../packages/core/src/adapters/fs/git-commit-driver.ts')>();
  return { ...actual, createGitCommitDriver(...args: Parameters<typeof actual.createGitCommitDriver>) {
    const driver = actual.createGitCommitDriver(...args);
    return { ...driver, open(...input: Parameters<typeof driver.open>) {
      const session = driver.open(...input);
      return { ...session, async verifyIndex(...entries: Parameters<typeof session.verifyIndex>) {
        if (fault.index) {
          const { GitCommitProcessError } = await import('../../../packages/core/src/ports/controlled-git-commit.ts');
          throw new GitCommitProcessError('output_limit', true);
        }
        return session.verifyIndex(...entries);
      } };
    } };
  } };
});

it.each(['online', 'restart', 'push-after-commit', 'lost-commit-receipt', 'rejected-commit', 'heartbeat-renewal', 'staged-before-intent'])('explicit resume completes a stopped Task commit without another coding Attempt or Runtime (%s)', async scenario => {
  const restart = scenario === 'restart';
  const lostReceipt = scenario === 'lost-commit-receipt';
  const rejectedCommit = scenario === 'rejected-commit';
  fault.index = scenario === 'staged-before-intent';
  fault.commit = !lostReceipt && !rejectedCommit && !fault.index;
  const fixture = await openBindingFixture({ confirmProjectProfile: true,
    verificationPolicy: { checkDefinitions: [{ checkKey: 'local', scope: 'task', kind: 'command',
      argv: [process.execPath, '-e', "console.log('SHIPLOOP_NODE_CHECK_RESULT='+JSON.stringify({schemaVersion:1,protocol:'shiploop.node-check',collected:true,testCount:1,targets:['local']}))"],
      cwdRef: null, environmentRef: null, timeout: 5000, required: true, requirementRefs: [] }],
    fullFallback: { checkRefs: ['local'] }, featureChecks: ['local'] },
    deliveryPolicy: { commitMode: 'task_and_feature', ...(scenario === 'push-after-commit' ? { auto_push: true, push_remote: 'origin' } : {}),
      gitIdentity: { name: 'Verified User', email: 'verified@example.test', confirmed: true } },
  });
  const remote = join(fixture.box.root, 'commit-recovery-remote.git');
  const hook = join(remote, 'hooks/pre-receive');
  const commitHook = join(fixture.box.repoDirA, '.git/hooks/pre-commit');
  if (rejectedCommit) {
    writeFileSync(commitHook, '#!/bin/sh\nexit 1\n');
    chmodSync(commitHook, 0o755);
  }
  if (scenario === 'push-after-commit') {
    execFileSync('git', ['init', '--bare', remote], { stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: fixture.box.repoDirA, stdio: 'pipe' });
    writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755);
  }
  const options = { dataRoot: fixture.box.dataRoot, nowUtcMs: () => BINDING_NOW,
    capabilityCatalog: createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'test-provider', models: ['fake-model'] }] }]),
    workRuntimeFactory: createFakeWorkRuntimeFactory({ providers: [{ providerId: 'test-provider', models: ['fake-model'] }],
      commandProcess: createCommandProcessAdapter({ stopGraceMs: 500, stopConfirmMs: 1000 }),
      toolCommands: { probe: { argv: ['/usr/bin/true'], timeoutMs: 5000 } },
      script: { schemaVersion: 1 as const, steps: [
        { op: 'write_file', path: 'README.md', content: 'verified work\n' },
        ...(scenario === 'staged-before-intent' ? [{ op: 'write_file' as const, path: 'new-source.ts', content: 'export const verified = true;\n' }] : []),
        { op: 'tool_command', name: 'probe' }, { op: 'message', role: 'assistant', text: 'done' },
      ] } }),
  };
  let core = await openCoreApplication(options);
  const db = fixture.session.database;
  try {
    await core.executionDebug.configure({ enabled: true, projectId: fixture.projectId });
    if (lostReceipt) db.exec(`CREATE TRIGGER injected_task_commit_failure BEFORE UPDATE ON git_operations
      WHEN NEW.operation_type='task_commit' AND NEW.status='succeeded'
      BEGIN SELECT RAISE(ABORT, 'injected Task commit receipt failure'); END`);
    await core.workExecution.scan();
    await expect.poll(() => db.prepare('SELECT status,reason FROM runs WHERE id=?').get(fixture.runId),
      { timeout: 60000 }).toMatchObject({ status: 'paused', reason: lostReceipt ? 'task_verification_failed'
        : rejectedCommit ? 'task_commit_failed' : fault.index ? 'task_commit_output_limit' : 'task_commit_git_failed' });
    if (lostReceipt) db.exec('DROP TRIGGER injected_task_commit_failure');
    const recordedGit = db.prepare('SELECT id,status FROM git_operations').all();
    expect(recordedGit).toEqual(lostReceipt ? [{ id: expect.any(String), status: 'pending' }]
      : rejectedCommit ? [{ id: expect.any(String), status: 'failed' }] : []);
    if (rejectedCommit) writeFileSync(commitHook, '#!/bin/sh\nexit 0\n');
    const starts = db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get();
    const attempt = db.prepare('SELECT id,execution_version FROM attempts').get();
    const checks = db.prepare('SELECT id,status FROM verification_batches').all();
    if (restart) {
      await core.workExecution.close(); await core.close();
      core = await openCoreApplication({ ...options, workStartupRecoveryRequired: true });
      await core.workExecution.recover();
      await core.executionDebug.configure({ enabled: true, projectId: fixture.projectId });
    }
    fault.commit = false; fault.index = false;
    const run = db.prepare('SELECT revision FROM runs WHERE id=?').get(fixture.runId) as { revision: number };
    const stale = await core.executionResume.prepareExecutionResume(fixture.projectId,
      { runId: fixture.runId, batchId: null }, run.revision + 1);
    expect(stale).toMatchObject({ kind: 'not_resumable', reason: 'stale_revision' });
    const workspace = db.prepare('SELECT canonical_path FROM managed_workspaces').get() as { canonical_path: string };
    const readme = join(workspace.canonical_path, 'README.md');
    const saved = readFileSync(readme);
    writeFileSync(readme, 'changed after verification\n');
    try {
      expect(await core.executionResume.prepareExecutionResume(fixture.projectId,
        { runId: fixture.runId, batchId: null }, run.revision)).toMatchObject({ kind: 'not_resumable' });
      expect(db.prepare('SELECT id,status FROM git_operations').all()).toEqual(recordedGit);
      expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
    } finally { writeFileSync(readme, saved); }
    if (scenario === 'staged-before-intent') {
      const evidence = db.prepare("SELECT id,storage_locator,content_hash FROM artifacts WHERE kind='task_commit_inspection'")
        .get() as { id: string; storage_locator: string; content_hash: string };
      expect(evidence).toBeDefined();
      for (const mismatch of ['wrong-attempt', 'corrupt-hash']) {
        if (mismatch === 'wrong-attempt') db.prepare('UPDATE artifacts SET storage_locator=? WHERE id=?')
          .run('attempts/another-attempt/commits/unrelated.json', evidence.id);
        else db.prepare('UPDATE artifacts SET content_hash=? WHERE id=?').run('0'.repeat(64), evidence.id);
        try {
          expect(await core.executionResume.prepareExecutionResume(fixture.projectId,
            { runId: fixture.runId, batchId: null, recoveryOnly: true }, run.revision))
            .toMatchObject({ kind: 'not_resumable' });
          expect(db.prepare('SELECT id,status FROM git_operations').all()).toEqual(recordedGit);
          expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
        } finally {
          db.prepare('UPDATE artifacts SET storage_locator=?,content_hash=? WHERE id=?')
            .run(evidence.storage_locator, evidence.content_hash, evidence.id);
        }
      }
    }
    const command = { schemaVersion: 5, commandId: randomUUID(), issuedAt: new Date(BINDING_NOW).toISOString(),
      operation: 'execution.resume', scope: { kind: 'project', projectId: fixture.projectId }, expectedRevision: run.revision,
      payload: { runId: fixture.runId, batchId: null, recoveryOnly: true } };
    if (scenario === 'heartbeat-renewal') fault.renew = () => {
      db.prepare(`UPDATE workspace_leases SET revision=revision+1, updated_at=updated_at+1,
        lease_until=lease_until+1000 WHERE project_id=?`).run(fixture.projectId);
      db.prepare(`UPDATE attempts SET revision=revision+1, updated_at=updated_at+1,
        lease_until=lease_until+1000 WHERE project_id=?`).run(fixture.projectId);
    };
    let receipt = await core.commandService.submit(createLocalOwnerPrincipal(), command);
    if (scenario === 'push-after-commit') {
      expect(receipt.status).toBe('rejected');
      const pending = db.prepare('SELECT revision,reason FROM runs WHERE id=?').get(fixture.runId) as { revision: number; reason: string };
      expect(pending.reason).toBe('auto_push_push_git_failed');
      const commits = db.prepare("SELECT id FROM git_operations WHERE operation_type='task_commit'").all();
      writeFileSync(hook, '#!/bin/sh\nexit 0\n');
      const next = { ...command, commandId: randomUUID(), expectedRevision: pending.revision };
      receipt = await core.commandService.submit(createLocalOwnerPrincipal(), next);
      expect(db.prepare("SELECT id FROM git_operations WHERE operation_type='task_commit'").all()).toEqual(commits);
      expect(await core.commandService.submit(createLocalOwnerPrincipal(), next)).toMatchObject({ replayed: true });
    }
    await core.executionDebug.flush();
    let debug = await core.executionDebug.read({ runId: fixture.runId, limit: 200 });
    const records = [...debug.records];
    while (debug.truncated) {
      debug = await core.executionDebug.read({ runId: fixture.runId, after: debug.cursor, limit: 200 });
      records.push(...debug.records);
    }
    expect(receipt, JSON.stringify({ receipt, errors: records.filter(row => row.event === 'resume.recovery.failure'),
      attempt: db.prepare('SELECT status,code_ref,diagnostic_ref,exit_code,execution_stage FROM attempts').all(),
      sessions: db.prepare('SELECT status FROM sessions').all(), checks: db.prepare('SELECT status FROM verification_batches').all(),
    })).toMatchObject({ status: 'completed', result: { recoveryOnly: true, resumed: false } });
    expect(db.prepare("SELECT status FROM tasks WHERE id='t-1'").get()).toEqual({ status: 'passed' });
    expect(db.prepare('SELECT id,execution_version FROM attempts').get()).toEqual(attempt);
    expect(db.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_start_reservations').get()).toEqual(starts);
    expect(db.prepare('SELECT id,status FROM verification_batches').all()).toEqual(checks);
    expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases').get()).toEqual({ n: 0 });
    if (lostReceipt) expect(db.prepare('SELECT id,status FROM git_operations').all())
      .toEqual([{ ...recordedGit[0] as object, status: 'succeeded' }]);
    if (rejectedCommit) expect(db.prepare('SELECT id,status FROM git_operations ORDER BY rowid').all())
      .toEqual([...recordedGit, { id: expect.any(String), status: 'succeeded' }]);
    expect(await core.commandService.submit(createLocalOwnerPrincipal(), command)).toMatchObject({ replayed: true });
  } finally { fault.index = false; fault.renew = undefined; await core.workExecution.close(); await core.close(); fixture.close(); }
}, 90000);
