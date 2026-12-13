import { expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPathService } from '../../../packages/core/src/adapters/fs/path-service.ts';
import { createWorkWorkspaceAuthority } from '../../../packages/core/src/adapters/fs/work-workspace.ts';
import { createWorkspaceInspector } from '../../../packages/core/src/adapters/fs/workspace-inspector.ts';
import { createFeatureWorktreePreparer } from '../../../packages/core/src/adapters/fs/feature-worktree-preparer.ts';
import { createGitPublicMetadataLock } from '../../../packages/core/src/adapters/fs/git-public-metadata-lock.ts';
import { createArtifactFileStore } from '../../../packages/core/src/adapters/fs/artifact-files.ts';
import { createSqliteStateStore } from '../../../packages/core/src/adapters/sqlite/state-store.ts';
import { createSqliteQueryStore } from '../../../packages/core/src/adapters/sqlite/query-store.ts';
import { createSqliteArtifactStore } from '../../../packages/core/src/adapters/sqlite/artifact-store.ts';
import { createSqliteTaskClaimStore } from '../../../packages/core/src/adapters/sqlite/task-claim-store.ts';
import { createSqliteWorkResourceAccess } from '../../../packages/core/src/adapters/sqlite/work-resources.ts';
import { runtimeStartReservationKey } from '../../../packages/core/src/application/runtime-start-reservation.ts';
import { verifyPreparationDirectoryIdentity } from '../../../packages/core/src/adapters/fs/preparation-directory-identity.ts';
import { recoverRetainedWorkspacePreparations, recoverCreatedWorkspacePreparations } from '../../../packages/core/src/adapters/sqlite/retained-preparation-recovery.ts';
import { createSqliteWorkspacePreparationStore, recoverUncreatedWorkspacePreparations } from '../../../packages/core/src/adapters/sqlite/workspace-preparation.ts';
import { createSqliteWorkspaceAccess } from '../../../packages/core/src/adapters/sqlite/workspace.ts';
import { createSqliteAttemptLifecycleStore } from '../../../packages/core/src/adapters/sqlite/attempt-lifecycle-store.ts';
import { createSqliteExecutionAccess } from '../../../packages/core/src/adapters/sqlite/execution-store.ts';
import { createSqliteRunDispatchSettlement } from '../../../packages/core/src/adapters/sqlite/dispatch-settlement.ts';
import { createSqliteExecutionResumeFactsReader } from '../../../packages/core/src/adapters/sqlite/execution-resume.ts';
import { createExecutionResumeService } from '../../../packages/core/src/application/execution-resume.ts';
import { createSqliteAttemptAccess } from '../../../packages/core/src/adapters/sqlite/attempt-store.ts';
import { createSqliteTaskDagStore } from '../../../packages/core/src/adapters/sqlite/task-dag-store.ts';
import { TRUSTED_PROJECT_PERMISSIONS_READER } from '../../../packages/core/src/ports/execution-input-prepare.ts';
import { enqueueAuthorizedRunInTransaction } from '../../../packages/core/src/application/execution-dispatch.ts';
import { createCompletedReceipt, PublicError } from '../../../packages/core/src/ports/commands.ts';
import { createResultRef } from '../../../packages/core/src/ports/command-receipts.ts';
import { validateWorkspaceBaseline } from '../../../packages/core/src/ports/workspace.ts';
import type { WorkspacePreparationStore } from '../../../packages/core/src/ports/workspace-preparation.ts';
import { createWorkspacePreparationService } from '../../../packages/core/src/application/workspace-preparation.ts';
import { createArtifactPublisher } from '../../../packages/core/src/application/artifact-publish.ts';
import { readFeatureBranch } from '../../helpers/feature-branch.ts';
import { NOW } from '../../helpers/p03-3/budget-fixture.ts';
import { commitAll } from '../../helpers/git-repo.ts';
import { openClaimFixture } from '../../helpers/p03-4/task-claim-fixture.ts';
import { git } from '../../helpers/git-repo.ts';

async function successorFixture(existing: boolean) {
  const f = await fixture([[], []]);
  const first = existing ? await f.service.prepare(f.input) : null;
  const source = f.box.box.repoDirA;
  const sourceBranch = git(['symbolic-ref', '--short', 'HEAD'], source).trim();
  git(['checkout', '-b', 'verified-predecessor'], source);
  writeFileSync(join(source, 'dependency.txt'), 'delivered dependency\n');
  commitAll(source, 'predecessor delivery');
  const target = git(['rev-parse', 'HEAD'], source).trim();
  git(['checkout', sourceBranch], source);
  const evidenceRef = first?.operation.result!.evidenceRefs[0]
    ?? await f.options.publishEvidence(f.ids.projectId, randomUUID(), { kind: 'fixture-unstarted' });
  createSqliteAttemptLifecycleStore(f.box.session, { workspaceAuthority: f.authority, nowUtcMs: () => NOW }).apply({
    ...f.input.identity, runId: f.input.runId, taskId: f.input.taskId, notificationId: 'fixture-old-planning-stopped',
    kind: 'preparation_failed', errorKind: 'configuration', evidenceRef });
  f.box.session.database.prepare("UPDATE runs SET status='cancelled' WHERE id=?").run(f.ids.runId);
  const dispatch = f.box.session.database.prepare('SELECT id,claim_version,owner_id,host_instance_id FROM run_dispatch_claims WHERE run_id=?').get(f.ids.runId) as
    { id: string; claim_version: number; owner_id: string; host_instance_id: string };
  f.box.session.transactWrite('fixture.releaseOldRun', () => createSqliteRunDispatchSettlement(f.box.session, { nowUtcMs: () => NOW })
    .settleInTransaction({ projectId: f.ids.projectId, runId: f.ids.runId, expected: { claimId: dispatch.id,
      claimVersion: dispatch.claim_version, ownerId: dispatch.owner_id, hostInstanceId: dispatch.host_instance_id } }));
  const run = createSqliteExecutionAccess(f.box.session, { nowUtcMs: () => NOW });
  const previous = f.box.session.transactWrite('fixture.readRun', () => run.getExecutionRunInTransaction(f.ids.projectId, f.ids.runId));
  const next = f.box.session.transactWrite('fixture.successorRun', () => run.insertExecutionRunInTransaction({
    projectId: f.ids.projectId, batchId: f.ids.batchId, featureId: f.box.featureId, runId: randomUUID(), purpose: 'execute',
    inputSnapshot: { ...previous.inputSnapshot, workspaceBaseline: { repositoryBindingId: f.workspace.binding.id,
      repositoryBindingRevision: f.workspace.binding.bindingRevision, baseCommit: target } }, configSnapshot: {},
    status: 'queued', scopeDigest: previous.scopeDigest, workKey: previous.workKey, dispatchOrdinal: 2,
    maxAttemptsPerRun: 2, runTimeLimitMs: 3600000, reason: null,
  }));
  f.box.atomic.transact('fixture.authorizeNewRun', tx => enqueueAuthorizedRunInTransaction(tx,
    { projectId: f.ids.projectId, runId: next.id, source: 'start' }));
  const claimed = createSqliteTaskClaimStore(f.box.session, { workspaceAuthority: f.authority, nowUtcMs: () => NOW })
    .claimTask({ ...f.inputTask(1), runId: next.id, workspace: f.token }).receipt;
  const input = { ...f.input, runId: next.id, taskId: claimed.attempt.taskId, claimKey: claimed.claimKey,
    operationId: randomUUID(), identity: { projectId: claimed.attempt.projectId, attemptId: claimed.attempt.id,
      owner: claimed.attempt.owner, hostInstanceId: claimed.attempt.hostInstanceId, executionVersion: claimed.attempt.executionVersion } };
  return { ...f, first, target, input, source };
}

it.each(['clean', 'dirty', 'diverged', 'receipt-retry', 'head-retry'] as const)('integrates a verified successor baseline into a retained worktree: %s', async mode => {
  const f = await successorFixture(true);
  try {
    const initial = f.first!.workspace;
    const sourceHead = git(['rev-parse', 'HEAD'], f.source);
    if (mode === 'dirty') writeFileSync(join(f.token.canonicalPath, 'local.txt'), 'preserve local work');
    if (mode === 'diverged') {
      writeFileSync(join(f.token.canonicalPath, 'local.txt'), 'preserve divergent work');
      commitAll(f.token.canonicalPath, 'recorded divergent work');
      // The preparation must never infer ownership of an unrecorded descendant.
    }
    const beforeHead = git(['rev-parse', 'HEAD'], f.token.canonicalPath);
    if (mode === 'head-retry') {
      const service = createWorkspacePreparationService({ ...f.options, store: { ...f.store,
        recordCheckpoint(...args) {
          if (args[2] === 'head') throw new Error('head_checkpoint_fault');
          f.store.recordCheckpoint(...args);
        } } });
      await expect(service.prepare(f.input)).rejects.toThrow('head_checkpoint_fault');
      expect(git(['rev-parse', 'HEAD'], f.token.canonicalPath).trim()).toBe(f.target);
    }
    if (mode === 'receipt-retry') {
      f.box.session.database.exec("CREATE TRIGGER successor_receipt_fault BEFORE UPDATE ON workspace_operations WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'successor_receipt_fault'); END");
      await expect(f.service.prepare(f.input)).rejects.toThrow('successor_receipt_fault');
      expect(git(['rev-parse', 'HEAD'], f.token.canonicalPath).trim()).toBe(f.target);
      f.box.session.database.exec('DROP TRIGGER successor_receipt_fault');
    }
    if (mode === 'dirty' || mode === 'diverged') {
      await expect(f.service.prepare(f.input)).rejects.toThrow();
      expect(git(['rev-parse', 'HEAD'], f.token.canonicalPath)).toBe(beforeHead);
      expect(readFileSync(join(f.token.canonicalPath, 'local.txt'), 'utf8')).toContain('preserve');
    } else {
      const result = await f.service.prepare(f.input);
      expect(result.operation.status).toBe('succeeded');
      expect(result.workspace.baseCommit).toBe(initial.baseCommit);
      expect(result.workspace.headCommit).toBe(f.target);
      expect(result.operation.inputSnapshot.baseline).toEqual(f.first!.operation.inputSnapshot.baseline);
      expect(readFileSync(join(f.token.canonicalPath, 'dependency.txt'), 'utf8')).toBe('delivered dependency\n');
      expect((await f.service.prepare(f.input)).workspace.headCommit).toBe(f.target);
      expect(f.box.session.database.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get())
        .toEqual({ attempts_created: 2, runtime_starts: 0 });
    }
    expect(git(['rev-parse', 'HEAD'], f.source)).toBe(sourceHead);
    expect(f.first!.workspace.baseCommit).toBe(initial.baseCommit);
  } finally { f.box.close(); }
}, 120000);

it('creates a successor worktree at a verified dependency commit outside source main', async () => {
  const f = await successorFixture(false);
  try {
    const sourceHead = git(['rev-parse', 'HEAD'], f.source);
    const result = await f.service.prepare(f.input);
    expect(result.operation.status).toBe('succeeded');
    expect(result.workspace.baseCommit).toBe(f.target);
    expect(result.workspace.headCommit).toBe(f.target);
    expect(git(['rev-parse', 'HEAD'], f.source)).toBe(sourceHead);
  } finally { f.box.close(); }
}, 120000);

it('rechecks a completed preparation and rejects an unrecorded descendant HEAD without resetting files', async () => {
  const f = await fixture();
  try {
    await f.service.prepare(f.input);
    writeFileSync(join(f.token.canonicalPath, 'external.txt'), 'unexpected external commit');
    commitAll(f.token.canonicalPath, 'unrecorded external progress');
    const head = git(['rev-parse', 'HEAD'], f.token.canonicalPath);
    await expect(f.service.prepare(f.input)).rejects.toThrow();
    expect(git(['rev-parse', 'HEAD'], f.token.canonicalPath)).toBe(head);
    expect(readFileSync(join(f.token.canonicalPath, 'external.txt'), 'utf8')).toBe('unexpected external commit');
    expect(f.box.session.database.prepare('SELECT state FROM workspace_leases').all()).toEqual(Array(3).fill({ state: 'quarantined' }));
  } finally { f.box.close(); }
}, 60_000);

it('reconciles Git creation after a receipt transaction failure and database reopen without repeating Git add', async () => {
  const f = await fixture();
  try {
    f.box.session.database.exec("CREATE TRIGGER fault BEFORE UPDATE ON workspace_operations WHEN NEW.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'receipt_fault'); END");
    await expect(f.service.prepare(f.input)).rejects.toThrow('receipt_fault');
    expect(existsSync(f.token.canonicalPath)).toBe(true);
    writeFileSync(join(f.token.canonicalPath, 'README.md'), 'preserved tracked progress');
    writeFileSync(join(f.token.canonicalPath, 'untracked.txt'), 'preserved untracked progress');
    writeFileSync(join(f.token.canonicalPath, '.gitignore'), 'ignored.local\n');
    writeFileSync(join(f.token.canonicalPath, 'ignored.local'), 'preserved ignored progress');
    const bytes = ['README.md', 'untracked.txt', '.gitignore', 'ignored.local'].map(name => readFileSync(join(f.token.canonicalPath, name)));
    f.box.session.database.exec('DROP TRIGGER fault');
    f.box.reopen();
    const service = createWorkspacePreparationService(assemble(f));
    const recovered = await service.prepare(f.input);
    expect(recovered.operation.status).toBe('succeeded');
    expect(recovered.operation.id).toBe(f.input.operationId);
    expect(recovered.workspace.codeDigest).not.toBeNull();
    expect(['README.md', 'untracked.txt', '.gitignore', 'ignored.local'].map(name => readFileSync(join(f.token.canonicalPath, name)))).toEqual(bytes);
    expect((git(['worktree', 'list', '--porcelain'], f.box.box.repoDirA).match(/worktree /g) ?? []).length).toBe(2);
    expect(f.box.session.database.prepare('SELECT COUNT(*) AS n FROM managed_workspaces').get()).toEqual({ n: 1 });
    expect(f.box.session.database.prepare('SELECT COUNT(*) AS n FROM workspace_operations').get()).toEqual({ n: 1 });
    expect((await service.prepare(f.input)).replay).toBe(true);
  } finally { f.box.close(); }
}, 60_000);

async function recordProgress(f: Awaited<ReturnType<typeof fixture>>) {
  const access = createSqliteWorkspaceAccess(f.box.session, { resources: f.resources, nowUtcMs: () => NOW });
  const workspace = access.readWorkspace(f.ids.projectId, f.box.featureId)!;
  const baseline = validateWorkspaceBaseline(access.readOperation(f.ids.projectId, f.input.operationId)!.inputSnapshot.baseline);
  const inspection = await f.inspector.inspect(baseline);
  const evidenceRef = await f.options.publishEvidence(f.ids.projectId, randomUUID(), { inspection, expectedHead: inspection.repository.headCommit });
  const operationId = randomUUID();
  const receipt = (step: string) => createCompletedReceipt({ commandId: randomUUID(), principalId: 'trusted-progress-test',
    operation: 'execution.start', scope: { kind: 'project', projectId: f.ids.projectId }, requestDigest: createHash('sha256').update(step).digest('hex'),
    issuedAt: new Date(NOW).toISOString(), completedAt: new Date(NOW).toISOString(),
    result: { workspaceOperationId: operationId, workspaceId: workspace.id }, resultRef: createResultRef(randomBytes(32)) });
  const intent = f.box.session.transactWrite('test.progress.intent', () => access.beginInTransaction({
    operationId, workspaceId: workspace.id, featureId: f.box.featureId, kind: 'retain', identity: f.input.identity,
    executionStage: 'commit', expectedWorkspaceRevision: workspace.revision, baseline, receipt: receipt('intent') }));
  return f.box.session.transactWrite('test.progress.result', () => access.finishInTransaction({
    operationId, identity: f.input.identity, expectedRevision: intent.operation.revision, expectedWorkspaceRevision: intent.workspace.revision,
    status: 'succeeded', workspaceStatus: 'retained', headCommit: inspection.repository.headCommit, codeDigest: inspection.codeDigest,
    result: { evidenceRefs: [evidenceRef], errorRef: null, startedAtUtcMs: NOW, endedAtUtcMs: NOW, durationMs: 0, exitCode: 0, signal: null },
    receipt: receipt('result') }));
}

it.each(['after_git', 'after_inspection', 'before_receipt'] as const)('recovers %s interruption into the same durable operation', async point => {
  const f = await fixture();
  try {
    const fault = createWorkspacePreparationService({ ...f.options,
      preparer: point === 'after_git' ? createFeatureWorktreePreparer({
        inspector: { async inspect(baseline) {
          if (validateWorkspaceBaseline(baseline).canonicalPath === f.token.canonicalPath) throw new Error('unexpected_inspection');
          return f.inspector.inspect(baseline);
        } }, confirmProcessIdentity: f.options.confirm }) : point === 'after_inspection' ? {
        async prepare(...args) { await f.options.preparer.prepare(...args); throw new Error('after_inspection_fault'); },
      } : f.options.preparer,
      store: point === 'after_git' ? { ...f.store,
        recordCheckpoint(...args) { f.store.recordCheckpoint(...args); if (args[2] === 'stop') throw new Error('after_git_fault'); },
      } : point === 'before_receipt' ? { ...f.store, finish() { throw new Error('before_receipt_fault'); } } : f.store,
    });
    await expect(fault.prepare(f.input)).rejects.toThrow(point + '_fault');
    expect(f.box.session.database.prepare('SELECT id, status FROM workspace_operations').get()).toEqual({ id: f.input.operationId, status: 'pending' });
    const refs = git(['show-ref'], f.box.box.repoDirA);
    f.box.reopen();
    const recovered = await createWorkspacePreparationService(assemble(f)).prepare(f.input);
    expect(recovered.operation.id).toBe(f.input.operationId);
    expect(recovered.operation.status).toBe('succeeded');
    expect(git(['show-ref'], f.box.box.repoDirA)).toBe(refs);
    expect(f.box.session.database.prepare('SELECT COUNT(*) AS n FROM workspace_operations').get()).toEqual({ n: 1 });
  } finally { f.box.close(); }
}, 60_000);

it.each(['wrong_branch', 'detached', 'replaced', 'foreign_repository', 'symlink'] as const)('refuses %s reuse and preserves bytes and isolation', async drift => {
  const f = await fixture();
  try {
    const prepared = await f.service.prepare(f.input);
    writeFileSync(join(f.token.canonicalPath, 'sentinel'), 'keep all progress');
    if (drift === 'wrong_branch') git(['checkout', '-b', 'external-branch'], f.token.canonicalPath);
    if (drift === 'detached') git(['checkout', '--detach'], f.token.canonicalPath);
    if (drift === 'replaced' || drift === 'symlink') {
      const moved = f.token.canonicalPath + '-original';
      renameSync(f.token.canonicalPath, moved);
      if (drift === 'replaced') cpSync(moved, f.token.canonicalPath, { recursive: true });
      else symlinkSync(moved, f.token.canonicalPath);
    }
    if (drift === 'foreign_repository') {
      renameSync(f.token.canonicalPath, f.token.canonicalPath + '-original');
      git(['worktree', 'add', '-b', f.branch, f.token.canonicalPath], f.box.box.repoDirB);
      writeFileSync(join(f.token.canonicalPath, 'sentinel'), 'keep all progress');
    }
    await expect(f.service.prepare(f.input)).rejects.toThrow();
    expect(readFileSync(join(f.token.canonicalPath, 'sentinel'), 'utf8')).toBe('keep all progress');
    const operation = f.box.session.database.prepare('SELECT result_json FROM workspace_operations WHERE id = ?').get(f.input.operationId) as { result_json: string };
    expect(JSON.parse(operation.result_json)).toEqual(prepared.operation.result);
    expect(f.box.session.database.prepare('SELECT state FROM workspace_leases').all()).toEqual(Array(3).fill({ state: 'quarantined' }));
  } finally { f.box.close(); }
}, 60_000);

it('keeps recorded committed progress and associates reuse with a newly claimed Attempt without changing old snapshots or budgets', async () => {
  const f = await fixture([[], [], []]);
  const archivePath = join(f.box.box.root, 'native-archive.sqlite');
  const archive = new DatabaseSync(archivePath);
  archive.exec("CREATE TABLE native_session (body TEXT); INSERT INTO native_session VALUES ('keep native session separate');");
  const nativeBytes = readFileSync(archivePath);
  try {
    f.box.session.transactWrite('test.previously-passed-task', () => {
      f.box.session.database.prepare("UPDATE tasks SET status = 'passed' WHERE id = 't-3'").run();
    });
    const passed = f.box.session.database.prepare("SELECT * FROM tasks WHERE id = 't-3'").get();
    const first = await f.service.prepare(f.input);
    writeFileSync(join(f.token.canonicalPath, 'progress.txt'), 'legitimate committed progress');
    commitAll(f.token.canonicalPath, 'authorized recorded progress');
    const progress = await recordProgress(f);
    writeFileSync(join(f.token.canonicalPath, 'dirty.txt'), 'additional untracked progress');
    const oldAttempt = f.box.session.database.prepare('SELECT input_snapshot FROM attempts WHERE id = ?').get(f.input.identity.attemptId);
    const lifecycle = createSqliteAttemptLifecycleStore(f.box.session, { workspaceAuthority: f.authority, nowUtcMs: () => NOW });
    const evidenceRef = first.operation.result!.evidenceRefs[0]!;
    expect(lifecycle.apply({ ...f.input.identity, runId: f.input.runId, taskId: f.input.taskId,
      notificationId: 'stop-preflight', kind: 'preparation_failed', errorKind: 'configuration', evidenceRef }).disposition).toBe('applied');
    // This preparation fixture models the separately tested explicit resume.
    f.box.session.database.prepare("UPDATE runs SET status='queued',reason=NULL WHERE id=?").run(f.ids.runId);
    const second = createSqliteTaskClaimStore(f.box.session, { workspaceAuthority: f.authority, nowUtcMs: () => NOW })
      .claimTask({ ...f.inputTask(1), workspace: f.token }).receipt;
    const input = { ...f.input, taskId: second.attempt.taskId, claimKey: second.claimKey, operationId: randomUUID(),
      identity: { projectId: f.ids.projectId, attemptId: second.attempt.id, owner: second.attempt.owner,
        hostInstanceId: second.attempt.hostInstanceId, executionVersion: second.attempt.executionVersion } };
    const reused = await f.service.prepare(input);
    expect(reused.workspace.id).toBe(first.workspace.id);
    expect(reused.workspace.baseCommit).toBe(first.workspace.baseCommit);
    expect(reused.workspace.headCommit).toBe(progress.workspace.headCommit);
    expect(reused.operation.identity.attemptId).toBe(second.attempt.id);
    expect(reused.workspace).toMatchObject({ attemptId: first.workspace.attemptId, ownerId: first.workspace.ownerId,
      hostInstanceId: first.workspace.hostInstanceId, executionVersion: first.workspace.executionVersion, runId: first.workspace.runId });
    expect(reused.operation).toMatchObject({ runId: second.attempt.runId,
      identity: { attemptId: second.attempt.id, owner: second.attempt.owner,
        hostInstanceId: second.attempt.hostInstanceId, executionVersion: second.attempt.executionVersion } });
    expect(reused.workspace.codeDigest).not.toBe(progress.workspace.codeDigest);
    expect(reused.operation.inputSnapshot.baseline).toEqual(first.operation.inputSnapshot.baseline);
    expect(f.box.session.database.prepare('SELECT input_snapshot FROM attempts WHERE id = ?').get(f.input.identity.attemptId)).toEqual(oldAttempt);
    expect(f.box.session.database.prepare('SELECT attempts_created, runtime_starts FROM execution_batches').get()).toEqual({ attempts_created: 2, runtime_starts: 0 });
    expect(f.box.session.database.prepare('SELECT status FROM tasks WHERE id = ?').get(f.input.taskId)).toEqual({ status: 'failed' });
    expect(readFileSync(join(f.token.canonicalPath, 'dirty.txt'), 'utf8')).toBe('additional untracked progress');
    expect((git(['worktree', 'list', '--porcelain'], f.box.box.repoDirA).match(/worktree /g) ?? []).length).toBe(2);
    expect(f.box.session.database.prepare('SELECT * FROM runtime_start_reservations').all()).toEqual([]);
    expect(f.box.session.database.prepare("SELECT * FROM tasks WHERE id = 't-3'").get()).toEqual(passed);
    expect(readFileSync(archivePath)).toEqual(nativeBytes);
    expect(archive.prepare('SELECT body FROM native_session').get()).toEqual({ body: 'keep native session separate' });
    expect(existsSync(join(f.token.canonicalPath, 'native-archive.sqlite'))).toBe(false);
  } finally { archive.close(); f.box.close(); }
}, 60_000);

it.each(['head', 'bytes'] as const)('rejects %s changes during evidence publication before marking preparation ready', async changed => {
  const f = await fixture();
  try {
    const service = createWorkspacePreparationService({ ...f.options,
      async publishEvidence(projectId, operationId, evidence) {
        const reference = await f.options.publishEvidence(projectId, operationId, evidence);
        if (operationId === f.input.operationId) {
          writeFileSync(join(f.token.canonicalPath, 'late.txt'), 'late protected bytes');
          if (changed === 'head') commitAll(f.token.canonicalPath, 'unrecorded concurrent HEAD');
        }
        return reference;
      } });
    await expect(service.prepare(f.input)).rejects.toThrow('workspace_changed_before_receipt');
    expect(readFileSync(join(f.token.canonicalPath, 'late.txt'), 'utf8')).toBe('late protected bytes');
    expect(f.box.session.database.prepare('SELECT status FROM workspace_operations').get()).toEqual({ status: 'pending' });
    expect(f.box.session.database.prepare('SELECT state FROM workspace_leases').all()).toEqual(Array(3).fill({ state: 'quarantined' }));
    if (changed === 'head') await expect(f.service.prepare(f.input)).rejects.toThrow('unexpected_head');
    else expect((await f.service.prepare(f.input)).operation.status).toBe('succeeded');
  } finally { f.box.close(); }
}, 60_000);

it('requires independent stop confirmation when Git launch evidence has no durable stopped receipt', async () => {
  const f = await fixture();
  try {
    const faultStore: WorkspacePreparationStore = { ...f.store,
      recordCheckpoint(...args) {
        if (args[2] === 'stop') throw new Error('lost_stop_receipt');
        f.store.recordCheckpoint(...args);
      } };
    await expect(createWorkspacePreparationService({ ...f.options, store: faultStore }).prepare(f.input)).rejects.toThrow('lost_stop_receipt');
    const before = git(['show-ref'], f.box.box.repoDirA);
    await expect(f.service.prepare(f.input)).rejects.toThrow('previous_git_stop_unconfirmed');
    await expect(createWorkspacePreparationService({ ...f.options,
      verifyPreparationStop: async () => ({ confirmed: false }) }).prepare(f.input)).rejects.toThrow('previous_git_stop_unconfirmed');
    expect(f.box.session.database.prepare('SELECT state FROM workspace_leases').all()).toEqual(Array(3).fill({ state: 'quarantined' }));
    const restored = await createWorkspacePreparationService({ ...f.options,
      verifyPreparationStop: async process => {
        expect(process.launchId).toMatch(/^[0-9a-f-]{36}$/);
        return { confirmed: true };
      } }).prepare(f.input);
    expect(restored.operation.status).toBe('succeeded');
    expect(git(['show-ref'], f.box.box.repoDirA)).toBe(before);
  } finally { f.box.close(); }
}, 60_000);

it('refuses an already launched Runtime even when preparation has a successful receipt', async () => {
  const f = await fixture();
  try {
    await f.service.prepare(f.input);
    f.box.session.transactWrite('test.live-runtime', () => f.resources.beginLaunchInTransaction(f.input.identity));
    const before = f.snapshot();
    await expect(f.service.prepare(f.input)).rejects.toThrow('attempt_not_live_preflight');
    expect(f.snapshot()).toEqual(before);
  } finally { f.box.close(); }
}, 60_000);

it('serializes competing recovery and fences late results/quarantine without overwriting completed receipts', async () => {
  const f = await fixture();
  let resume!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let inflight: ReturnType<typeof f.service.prepare> | undefined;
  try {
    const authorization = f.store.readAuthorization(f.input);
    const baseline = { repositoryBindingId: authorization.binding.id, repositoryBindingRevision: authorization.binding.bindingRevision,
      repoIdentity: authorization.binding.repoIdentity, gitCommonDir: authorization.binding.gitCommonDir!, canonicalPath: f.token.canonicalPath,
      branch: f.branch, baseCommit: authorization.baseCommit };
    const oldIntent = f.store.begin(f.input, baseline);
    let observation!: import("../../../packages/core/src/ports/workspace-preparation.ts").WorkspacePreparationOutcome;
    const service = createWorkspacePreparationService({ ...f.options,
      async publishEvidence(projectId, operationId, evidence) {
        if (operationId === f.input.operationId) {
          observation = evidence.outcome as typeof observation;
          entered(); await gate;
        }
        return f.options.publishEvidence(projectId, operationId, evidence);
      } });
    inflight = service.prepare(f.input);
    await ready;
    await expect(f.service.prepare(f.input)).rejects.toThrow();
    resume();
    const completed = await inflight;
    expect(completed.operation.status).toBe('succeeded');
    const before = f.snapshot();
    expect(() => f.store.finish(f.input, oldIntent, observation, completed.operation.result!.evidenceRefs[0]!)).toThrow('stale_preparation_revision');
    f.store.quarantine(f.input, oldIntent);
    expect(f.snapshot()).toEqual(before);
    expect(f.box.session.database.prepare('SELECT COUNT(*) AS n FROM managed_workspaces').get()).toEqual({ n: 1 });
    expect(f.box.session.database.prepare('SELECT COUNT(*) AS n FROM workspace_operations').get()).toEqual({ n: 1 });
  } finally { resume(); if (inflight) await inflight.catch(() => undefined); f.box.close(); }
}, 60_000);

it('does not adopt a manually created worktree without a durable managed directory checkpoint', async () => {
  const f = await fixture();
  try {
    mkdirSync(join(f.token.canonicalPath, '..'), { recursive: true });
    git(['worktree', 'add', '-b', f.branch, f.token.canonicalPath], f.box.box.repoDirA);
    writeFileSync(join(f.token.canonicalPath, 'unowned.txt'), 'unowned preserved bytes');
    const before = git(['show-ref'], f.box.box.repoDirA);
    const refused = await f.service.prepare(f.input);
    expect(refused.operation.status).toBe('failed');
    expect(git(['show-ref'], f.box.box.repoDirA)).toBe(before);
    expect(readFileSync(join(f.token.canonicalPath, 'unowned.txt'), 'utf8')).toBe('unowned preserved bytes');
    expect(f.box.session.database.prepare("SELECT id FROM command_receipts WHERE principal_id = 'core-workspace-directory'").get()).toBeUndefined();
  } finally { f.box.close(); }
}, 60_000);

it('freezes the explicitly confirmed commit and binding in the committed Run, not a later source HEAD', async () => {
  const f = await openClaimFixture();
  try {
    const run = f.box.session.database.prepare('SELECT input_snapshot FROM runs WHERE id = ?').get(f.ids.runId) as { input_snapshot: string };
    expect(JSON.parse(run.input_snapshot).workspaceBaseline).toEqual({
      repositoryBindingId: f.workspace.binding.id,
      repositoryBindingRevision: f.workspace.binding.bindingRevision,
      baseCommit: git(['rev-parse', 'HEAD'], f.box.box.repoDirA).trim(),
    });
  } finally { f.box.close(); }
});

function assemble(f: Pick<Awaited<ReturnType<typeof openClaimFixture>>, 'box' | 'ids'>) {
  const { session } = f.box;
  const paths = createPathService({ dataRoot: f.box.box.root,
    projectLookup: createSqliteStateStore(session), featureLookup: createSqliteQueryStore(session) });
  const authority = createWorkWorkspaceAuthority({ authorizedRoots: [f.box.box.root], preparationPaths: paths });
  const resources = createSqliteWorkResourceAccess(session, { workspaceAuthority: authority, nowUtcMs: () => NOW });
  const store = createSqliteWorkspacePreparationStore(session, { resources, workspaceAuthority: authority, nowUtcMs: () => NOW });
  const publisher = createArtifactPublisher({ artifacts: createSqliteArtifactStore(session, { nowUtcMs: () => NOW }),
    files: createArtifactFileStore({ dataRoot: f.box.box.root }), limits: { maxSizeBytes: 4 * 1024 * 1024, timeoutMs: 10_000 } });
  const publishEvidence = async (projectId: string, operationId: string, evidence: Readonly<Record<string, unknown>>) => {
    expect(session.database.inTransaction).toBe(false);
    const body = Buffer.from(JSON.stringify(evidence));
    const published = await publisher.publishArtifact({ projectId, kind: 'workspace_evidence', mediaType: 'application/json',
      expectedHash: createHash('sha256').update(body).digest('hex'), locator: `evidence/${operationId}.json`, content: [body] });
    return published.artifact.id;
  };
  const confirm = async (processIdentity: import("../../../packages/core/src/ports/command-process.ts").CommandProcessIdentity) => {
    await publishEvidence(f.ids.projectId, processIdentity.launchId, { processIdentity });
    return { launchId: processIdentity.launchId };
  };
  const inspector = createWorkspaceInspector({ authorizedRoots: [f.box.box.root], confirmProcessIdentity: confirm });
  const preparer = createFeatureWorktreePreparer({ inspector, confirmProcessIdentity: confirm });
  const gitLock = createGitPublicMetadataLock();
  return { store, authority, resources, gitLock, preparer, publishEvidence, inspector, confirm };
}

async function fixture(edges: string[][] = [[]]) {
  const f = await openClaimFixture(edges);
  const options = assemble(f);
  const token = await options.authority.verifyPreparation(f.workspace.binding, f.box.featureId);
  const claim = createSqliteTaskClaimStore(f.box.session, { workspaceAuthority: options.authority, nowUtcMs: () => NOW })
    .claimTask({ ...f.input(), workspace: token }).receipt;
  const identity = { projectId: f.ids.projectId, attemptId: claim.attempt.id, owner: claim.attempt.owner,
    hostInstanceId: claim.attempt.hostInstanceId, executionVersion: claim.attempt.executionVersion };
  const input = { identity, taskId: f.ids.taskId, runId: f.ids.runId, claimKey: claim.claimKey,
    operationId: randomUUID(), workspaceId: randomUUID() };
  return { ...f, ...options, inputTask: f.input, input, token, options, branch: readFeatureBranch(f.box.session, f.ids.projectId, f.box.featureId),
    service: createWorkspacePreparationService(options) };
}

it('prepares from detached source HEAD without changing the source checkout', async () => {
  const f = await fixture();
  try {
    const head = git(['rev-parse', 'HEAD'], f.box.box.repoDirA).trim();
    git(['checkout', '--detach', head], f.box.box.repoDirA);
    const prepared = await f.service.prepare(f.input);
    expect(prepared.operation.status).toBe('succeeded');
    expect(prepared.workspace.headCommit).toBe(head);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], f.box.box.repoDirA).trim()).toBe('HEAD');
  } finally { f.box.close(); }
}, 120000);

it('preserves the failing Git step, exit code and redacted stderr in preparation evidence', async () => {
  const f = await fixture();
  try {
    const binding = f.workspace.binding;
    const baseline = { repositoryBindingId: binding.id, repositoryBindingRevision: binding.bindingRevision,
      repoIdentity: binding.repoIdentity, gitCommonDir: binding.gitCommonDir!, canonicalPath: f.token.canonicalPath,
      branch: f.branch, baseCommit: 'f'.repeat(40) };
    const outcome = await f.preparer.prepare(binding, baseline, randomUUID(), () => {}, {
      directoryIdentity: null, expectedHead: baseline.baseCommit, unfinishedProcesses: [],
      recordDirectory: () => {}, recordProcess: () => {}, recordStop: () => {},
    });
    expect(outcome.reason).toBe('git_command_failed');
    expect(outcome.diagnostic).toMatchObject({ step: 'cat-file', exitCode: 128 });
    expect(outcome.diagnostic!.stderr).toContain('fatal');
    expect(outcome.diagnostic!.stderr).not.toContain(binding.canonicalPath);
  } finally { f.box.close(); }
}, 60000);

for (const obstruction of ['none', 'planning-history', 'files', 'unknown-stop', 'runtime-reservation', 'stale-proof', 'registered-path'] as const) {
  it(`resumes an uncreated workspace only with stopped preparation evidence: ${obstruction}`, async () => {
    const f = await fixture();
    try {
      git(['branch', f.branch], f.box.box.repoDirA);
      const failed = await f.service.prepare(f.input);
      expect(failed.operation.status).toBe('failed');
      expect(failed.workspace.status).toBe('retained');
      expect(existsSync(f.token.canonicalPath)).toBe(false);
      git(['branch', '-D', f.branch], f.box.box.repoDirA);
      const db = f.box.session.database;
      if (obstruction === 'planning-history') {
        const run = db.prepare('SELECT * FROM runs WHERE id=?').get(f.ids.runId) as Record<string, unknown>;
        const history = { ...run, id: randomUUID(), purpose: 'plan', status: 'succeeded', dispatch_ordinal: 100 };
        const keys = Object.keys(history);
        db.prepare(`INSERT INTO runs(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...Object.values(history));
        db.prepare('INSERT INTO runtime_start_reservations(id,created_at,updated_at,project_id,batch_id,run_id,start_key) VALUES(?,?,?,?,?,?,?)')
          .run(randomUUID(), NOW, NOW, f.ids.projectId, f.ids.batchId, history.id, 'planner-start');
      }
      if (obstruction === 'registered-path') {
        git(['worktree','add','-b',f.branch,f.token.canonicalPath], f.box.box.repoDirA);
        rmSync(f.token.canonicalPath, { recursive: true });
      }
      if (obstruction === 'files') {
        mkdirSync(f.token.canonicalPath, { recursive: true });
        writeFileSync(join(f.token.canonicalPath, 'preserve.txt'), 'unowned');
      }
      if (obstruction === 'unknown-stop') {
        const launchId = randomUUID();
        f.box.atomic.transact('fixture.unknownProcess', tx => tx.saveReceipt(createCompletedReceipt({
          principalId: 'core-workspace-process', commandId: launchId, operation: 'execution.start', scope: { kind: 'project', projectId: f.ids.projectId },
          requestDigest: 'c'.repeat(64), issuedAt: new Date(NOW).toISOString(), completedAt: new Date(NOW).toISOString(),
          resultRef: createResultRef(randomBytes(32)), result: { workspaceId: f.input.workspaceId, value: { launchId } },
        })));
      }
      const reserve = () => db.prepare('INSERT INTO runtime_start_reservations(id,created_at,updated_at,project_id,batch_id,run_id,start_key) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), NOW, NOW, f.ids.projectId, f.ids.batchId, f.ids.runId, 'unexpected-start');
      if (obstruction === 'runtime-reservation') reserve();
      const service = createExecutionResumeService({
        facts: createSqliteExecutionResumeFactsReader(f.box.session, { nowUtcMs: () => NOW }),
        dag: createSqliteTaskDagStore(f.box.session), attempts: createSqliteAttemptAccess(f.box.session),
        permissions: TRUSTED_PROJECT_PERMISSIONS_READER, inspectorFor: async () => f.inspector, nowMs: () => NOW,
      });
      const prepared = await service.prepareExecutionResume(f.ids.projectId, { runId: f.ids.runId, batchId: null });
      if (obstruction === 'none' || obstruction === 'planning-history' || obstruction === 'stale-proof') {
        expect(prepared.kind).toBe('ready');
        const before = db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches WHERE id=?').get(f.ids.batchId);
        if (obstruction === 'stale-proof') reserve();
        const revision = (db.prepare('SELECT revision FROM runs WHERE id=?').get(f.ids.runId) as {revision:number}).revision;
        const commandId = randomUUID(), issuedAt = new Date(NOW).toISOString();
        const receipt = f.box.atomic.transact('fixture.resume', tx => service.submitExecutionResume(
          { principalId: 'fixture', commandId, issuedAt, requestDigest: 'a'.repeat(64), scope: { kind: 'project', projectId: f.ids.projectId } },
          { scope: { kind: 'project', projectId: f.ids.projectId },
            expectedRevision: revision, payload: { runId: f.ids.runId, batchId: null } }, tx, prepared));
        expect(receipt.status).toBe(obstruction !== 'stale-proof' ? 'completed' : 'rejected');
        if (obstruction !== 'stale-proof') {
          expect(db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches WHERE id=?').get(f.ids.batchId)).toEqual(before);
          const task = db.prepare('SELECT revision,execution_version FROM tasks WHERE id=?').get(f.ids.taskId) as {revision:number;execution_version:number};
          const next = createSqliteTaskClaimStore(f.box.session, { workspaceAuthority: f.authority, nowUtcMs: () => NOW })
            .claimTask({ ...f.inputTask(), claimKey: randomUUID(), expectedRevision: task.revision,
              executionVersion: task.execution_version, workspace: f.token }).receipt;
          const preparedWorkspace = await f.service.prepare({ ...f.input, claimKey: next.claimKey, operationId: randomUUID(),
            identity: { ...f.input.identity, attemptId: next.attempt.id, executionVersion: next.attempt.executionVersion } });
          expect(preparedWorkspace.operation.status).toBe('succeeded');
          expect(db.prepare('SELECT status FROM attempts WHERE id=?').get(f.input.identity.attemptId)).toEqual({ status: 'failed' });
        }
      } else expect(prepared).toMatchObject({ kind: 'not_resumable', reason: 'workspace_invalid' });
      if (obstruction === 'files') expect(readFileSync(join(f.token.canonicalPath, 'preserve.txt'), 'utf8')).toBe('unowned');
    } finally { f.box.close(); }
  }, 120000);
}

it('creates and verifies a first worktree at the confirmed commit, preserving dirty source bytes, HEAD, index and all existing refs', async () => {
  const f = await fixture();
  try {
    const source = f.box.box.repoDirA;
    const baseCommit = git(['rev-parse', 'HEAD'], source).trim();
    writeFileSync(join(source, 'later.txt'), 'source later commit\n');
    commitAll(source, 'advance after explicit confirmation');
    writeFileSync(join(source, 'README.md'), 'dirty tracked source bytes\n');
    writeFileSync(join(source, 'only-source.txt'), 'dirty untracked source bytes\n');
    writeFileSync(join(source, '.gitignore'), 'ignored.local\n');
    writeFileSync(join(source, 'ignored.local'), 'preserved ignored source\n');
    const head = git(['rev-parse', 'HEAD'], source), refs = git(['for-each-ref', '--format=%(refname) %(objectname)'], source);
    const indexPath = git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], source).trim();
    const index = readFileSync(indexPath);
    const dirty = ['README.md', 'only-source.txt', '.gitignore', 'ignored.local'].map(name => readFileSync(join(source, name)));
    const prepared = await f.service.prepare(f.input);
    expect(prepared.operation.status, JSON.stringify(prepared.receipt)).toBe('succeeded');
    expect(prepared.workspace).toMatchObject({ status: 'ready', baseCommit, headCommit: baseCommit, branch: f.branch,
      canonicalPath: f.token.canonicalPath, gitCommonDir: f.workspace.binding.gitCommonDir });
    expect(git(['rev-parse', 'HEAD'], f.token.canonicalPath).trim()).toBe(baseCommit);
    expect(git(['symbolic-ref', '--short', 'HEAD'], f.token.canonicalPath).trim()).toBe(f.branch);
    expect(existsSync(join(f.token.canonicalPath, 'only-source.txt'))).toBe(false);
    expect(existsSync(join(f.token.canonicalPath, 'later.txt'))).toBe(false);
    expect(git(['rev-parse', 'HEAD'], source)).toBe(head);
    expect(git(['for-each-ref', '--format=%(refname) %(objectname)'], source).trim().split('\n').sort())
      .toEqual((refs + `refs/heads/${f.branch} ${baseCommit}\n`).trim().split('\n').sort());
    expect(readFileSync(indexPath)).toEqual(index);
    expect(['README.md', 'only-source.txt', '.gitignore', 'ignored.local'].map(name => readFileSync(join(source, name)))).toEqual(dirty);
    expect(f.box.session.database.prepare('SELECT status, execution_stage, usage_summary FROM attempts').get())
      .toEqual({ status: 'preparing', execution_stage: 'preflight', usage_summary: null });
    expect(f.box.session.database.prepare('SELECT status FROM runs').get()).toEqual({ status: 'queued' });
    expect(f.box.session.database.prepare('SELECT runtime_starts FROM execution_batches').get()).toEqual({ runtime_starts: 0 });
    expect(f.box.session.database.prepare('SELECT * FROM runtime_start_reservations').all()).toEqual([]);
    expect(f.box.session.database.prepare('SELECT status FROM tasks').get()).toEqual({ status: 'running' });
    expect(f.box.session.database.prepare("SELECT status FROM artifacts WHERE id = ?").get(prepared.operation.result!.evidenceRefs[0])).toEqual({ status: 'ready' });
    expect(f.box.session.database.prepare('SELECT state FROM workspace_leases').all()).toEqual(Array(3).fill({ state: 'held' }));
    const again = await f.service.prepare(f.input);
    expect(again.replay).toBe(true);
    expect(again.operation.status).toBe('succeeded');
  } finally { f.box.close(); }
}, 60_000);

it('prepares the fixed SHA while source files, ignored logs, HEAD and unrelated refs change concurrently', async () => {
  const f = await fixture();
  let edited = false;
  try {
    const source = f.box.box.repoDirA;
    const baseCommit = git(['rev-parse', 'HEAD'], source).trim();
    const preparer = createFeatureWorktreePreparer({ inspector: {
      async inspect(baseline) {
        if (!edited && (baseline as { canonicalPath: string }).canonicalPath === f.token.canonicalPath) {
          edited = true;
          writeFileSync(join(source, 'concurrent.txt'), 'parallel bug fix\n');
          commitAll(source, 'parallel source commit');
          git(['branch', 'parallel-planner'], source);
          writeFileSync(join(source, 'README.md'), 'parallel uncommitted edit\n');
          writeFileSync(join(source, '.gitignore'), 'background.log\n');
          writeFileSync(join(source, 'background.log'), 'parallel logger\n');
        }
        return f.inspector.inspect(baseline);
      },
    }, confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) });
    const prepared = await createWorkspacePreparationService({ ...f.options, preparer }).prepare(f.input);
    expect(prepared.operation.status, JSON.stringify(prepared.operation)).toBe('succeeded');
    expect(edited).toBe(true);
    expect(git(['rev-parse', 'HEAD'], f.token.canonicalPath).trim()).toBe(baseCommit);
    expect(git(['rev-parse', 'HEAD'], source).trim()).not.toBe(baseCommit);
    expect(readFileSync(join(source, 'README.md'), 'utf8')).toBe('parallel uncommitted edit\n');
    expect(readFileSync(join(source, 'background.log'), 'utf8')).toBe('parallel logger\n');
    expect(existsSync(join(f.token.canonicalPath, 'concurrent.txt'))).toBe(false);
  } finally { f.box.close(); }
}, 60_000);

it.each(['branch', 'directory', 'base_commit'] as const)('retains pre-creation %s failure, refunds only code classification and never alters the source', async conflict => {
  const f = await fixture();
  try {
    const source = f.box.box.repoDirA;
    if (conflict === 'branch') git(['branch', f.branch], source);
    if (conflict === 'directory') { mkdirSync(f.token.canonicalPath, { recursive: true }); writeFileSync(join(f.token.canonicalPath, 'sentinel'), 'keep'); }
    if (conflict === 'base_commit') {
      const confirmed = git(['rev-parse', 'HEAD'], source).trim();
      writeFileSync(join(source, 'later.txt'), 'advance'); commitAll(source, 'advance');
      rmSync(join(f.workspace.binding.gitCommonDir!, 'objects', confirmed.slice(0, 2), confirmed.slice(2)));
    }
    const refs = git(['show-ref'], source), head = git(['rev-parse', 'HEAD'], source);
    const failed = await f.service.prepare(f.input);
    expect(failed.operation.status).toBe('failed');
    expect(failed.workspace.status).toBe('retained');
    expect(failed.operation.result!.errorRef).not.toBeNull();
    expect(f.box.session.database.prepare('SELECT status, error_kind, execution_stage, usage_summary FROM attempts').get())
      .toEqual({ status: 'failed', error_kind: 'workspace', execution_stage: 'preflight', usage_summary: null });
    expect(f.box.session.database.prepare('SELECT attempt_counter, code_attempts_used, status FROM tasks').get())
      .toEqual({ attempt_counter: 1, code_attempts_used: 0, status: 'failed' });
    expect(f.box.session.database.prepare('SELECT attempts_created, runtime_starts FROM execution_batches').get())
      .toEqual({ attempts_created: 1, runtime_starts: 0 });
    expect(f.box.session.database.prepare('SELECT * FROM workspace_leases').all()).toEqual([]);
    expect(git(['show-ref'], source)).toBe(refs); expect(git(['rev-parse', 'HEAD'], source)).toBe(head);
    if (conflict === 'directory') expect(readFileSync(join(f.token.canonicalPath, 'sentinel'), 'utf8')).toBe('keep');
    else expect(existsSync(f.token.canonicalPath)).toBe(false);
  } finally { f.box.close(); }
}, 60_000);

it.each(['git_metadata_queue_timeout', 'git_native_lock', 'git_operation_in_progress'])(
  'settles an untouched workspace when Git admission fails: %s', async reason => {
    const f = await fixture();
    try {
      const service = createWorkspacePreparationService({ ...f.options,
        gitLock: { ...f.gitLock, async acquire() {
          throw new PublicError('resource_busy', 'GitMetadataQueue.acquire', undefined, { details: { reason } });
        } },
        preparer: { async prepare() { throw new Error('must_not_start_git'); } },
      });
      const result = await service.prepare(f.input);
      expect(result.operation.status).toBe('failed');
      expect(result.workspace.status).toBe('retained');
      expect(existsSync(f.token.canonicalPath)).toBe(false);
      expect(f.box.session.database.prepare('SELECT status FROM runs').get()).toEqual({ status: 'paused' });
      expect(f.box.session.database.prepare('SELECT status FROM attempts').get()).toEqual({ status: 'failed' });
      expect(f.box.session.database.prepare('SELECT * FROM workspace_leases').all()).toEqual([]);
      expect(f.box.session.database.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get())
        .toEqual({ attempts_created: 1, runtime_starts: 0 });
      expect(result.receipt.status).toBe('completed');
      expect(result.operation.result!.errorRef).not.toBeNull();
    } finally { f.box.close(); }
  }, 60000);

it.each(['none', 'files', 'checkpoint', 'runtime', 'binding'])(
  'recovers a historical pending preparation only with positive untouched evidence: %s', async obstruction => {
    const f = await fixture();
    try {
      const service = createWorkspacePreparationService({ ...f.options,
        gitLock: { ...f.gitLock, async acquire() { throw new Error('historical_lock_failure'); } },
      });
      await expect(service.prepare(f.input)).rejects.toThrow('historical_lock_failure');
      const db = f.box.session.database;
      if (obstruction === 'files') { mkdirSync(f.token.canonicalPath, { recursive: true }); writeFileSync(join(f.token.canonicalPath, 'keep'), 'keep'); }
      if (obstruction === 'checkpoint') {
        const op = f.store.begin(f.input, { repositoryBindingId: f.workspace.binding.id,
          repositoryBindingRevision: f.workspace.binding.bindingRevision, repoIdentity: f.workspace.binding.repoIdentity,
          canonicalPath: f.token.canonicalPath, gitCommonDir: f.workspace.binding.gitCommonDir!, branch: f.branch,
          baseCommit: git(['rev-parse','HEAD'],f.box.box.repoDirA).trim() });
        f.store.recordCheckpoint(f.input, op, 'directory', { device: '1', inode: '1', birthtimeNs: '1' });
      }
      if (obstruction === 'runtime') db.prepare('INSERT INTO runtime_start_reservations(id,created_at,updated_at,project_id,batch_id,run_id,start_key) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), NOW, NOW, f.ids.projectId, f.ids.batchId, f.ids.runId, 'unexpected');
      const run = () => recoverUncreatedWorkspacePreparations(f.box.session, {
        resources: f.resources, workspaceAuthority: obstruction === 'binding'
          ? { ...f.authority, async verifyPreparation() { throw new Error('repository_binding_changed'); } } : f.authority,
        inspectorFor: async () => f.inspector, publishEvidence: f.options.publishEvidence, nowUtcMs: () => NOW,
      });
      const counters = db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get();
      await run();
      expect(db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get()).toEqual(counters);
      if (obstruction === 'none') {
        expect(db.prepare('SELECT status FROM runs').get()).toEqual({ status: 'paused' });
        expect(db.prepare('SELECT status FROM attempts').get()).toEqual({ status: 'failed' });
        expect(db.prepare('SELECT status FROM workspace_operations').get()).toEqual({ status: 'failed' });
        expect(db.prepare('SELECT status FROM managed_workspaces').get()).toEqual({ status: 'retained' });
        expect(db.prepare('SELECT * FROM workspace_leases').all()).toEqual([]);
        expect(db.prepare("SELECT COUNT(*) AS n FROM run_dispatch_claims WHERE state<>'released'").get()).toEqual({ n: 0 });
        expect(db.prepare("SELECT COUNT(*) AS n FROM execution_slot_claims WHERE state<>'released'").get()).toEqual({ n: 0 });
        await run();
        expect(db.prepare('SELECT COUNT(*) AS n FROM attempt_notifications').get()).toEqual({ n: 1 });
        expect((await createExecutionResumeService({ facts: createSqliteExecutionResumeFactsReader(f.box.session),
          dag: createSqliteTaskDagStore(f.box.session), attempts: createSqliteAttemptAccess(f.box.session),
          permissions: TRUSTED_PROJECT_PERMISSIONS_READER, inspectorFor: async () => f.inspector, nowMs: () => NOW,
        }).prepareExecutionResume(f.ids.projectId, { runId: f.ids.runId, batchId: null })).kind).toBe('ready');
      } else {
        expect(db.prepare('SELECT status FROM attempts').get()).toEqual({ status: 'preparing' });
        expect(db.prepare('SELECT status FROM workspace_operations').get()).toEqual({ status: 'pending' });
        expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases').get()).toEqual({ n: 3 });
      }
    } finally { f.box.close(); }
  }, 60000);

it('restores proven uncreated preparation quarantine and releases its old dispatch generation', async () => {
  const f = await fixture();
  try {
    git(['branch', f.branch], f.box.box.repoDirA);
    const failure = await f.service.prepare(f.input);
    expect(failure.operation.status).toBe('failed');
    git(['branch', '-D', f.branch], f.box.box.repoDirA);
    const db = f.box.session.database;
    db.prepare("UPDATE managed_workspaces SET status='quarantined',revision=revision+1 WHERE id=?").run(f.input.workspaceId);
    const counters = db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get();
    await recoverUncreatedWorkspacePreparations(f.box.session, { resources: f.resources,
      workspaceAuthority: f.authority, inspectorFor: async () => f.inspector,
      publishEvidence: f.options.publishEvidence, nowUtcMs: () => NOW });
    expect(db.prepare('SELECT status FROM managed_workspaces').get()).toEqual({ status: 'retained' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM run_dispatch_claims WHERE state<>'released'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_slot_claims WHERE state<>'released'").get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get()).toEqual(counters);
    expect(db.prepare('SELECT status FROM attempts').get()).toEqual({ status: 'failed' });
  } finally { f.box.close(); }
}, 60000);

it('quarantines partial creation/post-create verification failure without reset or removal', async () => {
  const f = await fixture();
  try {
    const preparer = createFeatureWorktreePreparer({ inspector: {
      async inspect(baseline) {
        if ((baseline as { canonicalPath: string }).canonicalPath === f.token.canonicalPath) throw new Error('verification_failed');
        return createWorkspaceInspector({ authorizedRoots: [f.box.box.root], confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) }).inspect(baseline);
      },
    }, confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) });
    const blocked = await createWorkspacePreparationService({ ...f.options, preparer }).prepare(f.input);
    expect(blocked.operation.status).toBe('blocked'); expect(blocked.workspace.status).toBe('quarantined');
    expect(existsSync(f.token.canonicalPath)).toBe(true);
    expect(git(['rev-parse', f.branch], f.box.box.repoDirA).trim()).toBe(blocked.workspace.baseCommit);
    expect(f.box.session.database.prepare('SELECT state FROM workspace_leases').all()).toEqual(Array(3).fill({ state: 'quarantined' }));
    expect(f.box.session.database.prepare('SELECT status, error_kind FROM attempts').get()).toEqual({ status: 'failed', error_kind: 'workspace' });
  } finally { f.box.close(); }
}, 60_000);

it.each(['none', 'writer', 'missing-stop', 'changed', 'identity', 'runtime', 'cas'] as const)(
  'reconciles owned initial creation after terminal preflight failure only with stopped clean proof: %s', async obstruction => {
    const f = await fixture();
    try {
      const preparer = createFeatureWorktreePreparer({ inspector: { async inspect() { throw new Error('verification_failed'); } },
        confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) });
      const blocked = await createWorkspacePreparationService({ ...f.options, preparer }).prepare(f.input);
      expect(blocked.operation.status).toBe('blocked');
      const db = f.box.session.database;
      const history = db.prepare('SELECT status,revision FROM attempts').all();
      const budget = db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').all();
      if (obstruction === 'missing-stop') db.prepare("DELETE FROM command_receipts WHERE principal_id='core-workspace-stop'").run();
      if (obstruction === 'changed') writeFileSync(join(f.token.canonicalPath, 'preserve.txt'), 'uncommitted');
      if (obstruction === 'runtime') db.prepare('UPDATE attempts SET invocation_id=?').run(randomUUID());
      const recover = () => recoverCreatedWorkspacePreparations(f.box.session, {
        resources: f.resources, workspaceAuthority: f.authority, gitLock: f.gitLock,
        inspectorFor: async () => f.inspector,
        observeStopped: async () => ({ confirmed: obstruction !== 'writer' }),
        verifyDirectory: async (baseline, expected) => obstruction !== 'identity' && verifyPreparationDirectoryIdentity(baseline, expected),
        publishEvidence: async (...args) => {
          const evidence = await f.options.publishEvidence(...args);
          if (obstruction === 'cas') db.prepare('UPDATE managed_workspaces SET revision=revision+1').run();
          return evidence;
        }, nowUtcMs: () => NOW,
      });
      await recover();
      expect(db.prepare('SELECT status,revision FROM attempts').all()).toEqual(history);
      expect(db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').all()).toEqual(budget);
      expect(db.prepare('SELECT status FROM workspace_operations').get()).toEqual({ status: 'blocked' });
      expect(db.prepare('SELECT status FROM managed_workspaces').get()).toEqual({ status: obstruction === 'none' ? 'retained' : 'quarantined' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases').get()).toEqual({ n: obstruction === 'none' ? 0 : 3 });
      if (obstruction === 'none') {
        await recover();
        const ready = await createExecutionResumeService({ facts: createSqliteExecutionResumeFactsReader(f.box.session),
          dag: createSqliteTaskDagStore(f.box.session), attempts: createSqliteAttemptAccess(f.box.session),
          permissions: TRUSTED_PROJECT_PERMISSIONS_READER, inspectorFor: async () => f.inspector })
          .prepareExecutionResume(f.ids.projectId, { runId: f.ids.runId, batchId: null });
        expect(ready.kind).toBe('ready');
      }
      if (obstruction === 'changed') expect(readFileSync(join(f.token.canonicalPath, 'preserve.txt'), 'utf8')).toBe('uncommitted');
    } finally { f.box.close(); }
  }, 60_000);

it.each(['owner', 'hostInstanceId', 'executionVersion', 'runId', 'claimKey'] as const)('rejects uncommitted or crossed %s before any Git mutation', async field => {
  const f = await fixture();
  try {
    const input = field === 'runId' || field === 'claimKey' ? { ...f.input, [field]: 'wrong' }
      : { ...f.input, identity: { ...f.input.identity, [field]: field === 'executionVersion' ? 2 : 'wrong' } };
    const before = f.snapshot();
    await expect(f.service.prepare(input)).rejects.toThrow();
    expect(f.snapshot()).toEqual(before);
    expect(existsSync(f.token.canonicalPath)).toBe(false);
    expect(f.box.session.database.prepare('SELECT * FROM workspace_operations').all()).toEqual([]);
  } finally { f.box.close(); }
});


it.each(['none', 'writer', 'identity', 'runtime', 'reservation', 'write-intent', 'missing-stop', 'changed', 'cas'] as const)(
  'settles a pending retained preparation only after read-only fenced proof: %s', async obstruction => {
    const f = await successorFixture(true);
    try {
      const service = createWorkspacePreparationService({ ...f.options,
        gitLock: { ...f.gitLock, async acquire() { throw new Error('retained-preparation-fault'); } },
      });
      await expect(service.prepare(f.input)).rejects.toThrow('retained-preparation-fault');
      const db = f.box.session.database;
      writeFileSync(join(f.token.canonicalPath, 'preserved.txt'), 'original local work');
      const counts = db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get();
      const history = db.prepare('SELECT COUNT(*) AS n FROM attempts').get();
      let observations = 0;
      const run = () => recoverRetainedWorkspacePreparations(f.box.session, {
        resources: f.resources, workspaceAuthority: f.authority, gitLock: f.gitLock,
        inspectorFor: async () => ({ async inspect(baseline) {
          const observed = await f.inspector.inspect(baseline);
          if (obstruction === 'changed' && ++observations === 1)
            writeFileSync(join(f.token.canonicalPath, 'preserved.txt'), 'concurrent edit');
          return observed;
        } }),
        observeStopped: async () => ({ confirmed: obstruction !== 'writer' }),
        verifyDirectory: async (baseline, expected) => obstruction !== 'identity' && verifyPreparationDirectoryIdentity(baseline, expected),
        publishEvidence: async (...args) => {
          const result = await f.options.publishEvidence(...args);
          if (obstruction === 'cas') db.prepare('UPDATE managed_workspaces SET revision=revision+1 WHERE id=?').run(f.input.workspaceId);
          return result;
        }, nowUtcMs: () => NOW,
      });
      if (obstruction === 'reservation') db.prepare('INSERT INTO runtime_start_reservations(id,created_at,updated_at,project_id,batch_id,run_id,start_key) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), NOW, NOW, f.ids.projectId, f.ids.batchId, f.input.runId,
          runtimeStartReservationKey(f.input.identity.attemptId, f.input.identity.executionVersion));
      if (obstruction === 'write-intent') {
        const intent = f.store.begin(f.input, { ...validateWorkspaceBaseline(f.first!.operation.inputSnapshot.baseline), baseCommit: f.target });
        f.store.recordCheckpoint(f.input, intent, 'integration-intent', { beforeHead: f.first!.workspace.headCommit!, targetCommit: f.target });
      }
      if (obstruction === 'missing-stop') db.prepare("DELETE FROM command_receipts WHERE principal_id='core-workspace-stop'").run();
      if (obstruction === 'runtime') {
        db.prepare('UPDATE attempts SET invocation_id=? WHERE id=?').run(randomUUID(), f.input.identity.attemptId);
      }
      await run();
      expect(db.prepare('SELECT attempts_created,runtime_starts FROM execution_batches').get()).toEqual(counts);
      expect(db.prepare('SELECT COUNT(*) AS n FROM attempts').get()).toEqual(history);
      expect(readFileSync(join(f.token.canonicalPath, 'preserved.txt'), 'utf8')).toContain(obstruction === 'changed' ? 'concurrent edit' : 'original local work');
      const read = () => db.prepare('SELECT status FROM workspace_operations WHERE id=?').get(f.input.operationId);
      if (obstruction === 'none') {
        expect(read()).toEqual({ status: 'failed' });
        expect(db.prepare('SELECT status FROM attempts WHERE id=?').get(f.input.identity.attemptId)).toEqual({ status: 'failed' });
        expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases WHERE owner_id=?').get(f.input.identity.attemptId)).toEqual({ n: 0 });
        expect(db.prepare("SELECT COUNT(*) AS n FROM run_dispatch_claims WHERE run_id=? AND state<>'released'").get(f.input.runId)).toEqual({ n: 0 });
        expect(db.prepare('SELECT status FROM managed_workspaces').get()).toEqual({ status: 'retained' });
        expect(db.prepare('SELECT head_commit FROM managed_workspaces').get()).toEqual({ head_commit: f.first!.workspace.headCommit });
        expect(db.prepare('SELECT status FROM runs WHERE id=?').get(f.input.runId)).toEqual({ status: 'paused' });
        await run();
        expect(read()).toEqual({ status: 'failed' });
        const resumable = await createExecutionResumeService({ facts: createSqliteExecutionResumeFactsReader(f.box.session),
          dag: createSqliteTaskDagStore(f.box.session), attempts: createSqliteAttemptAccess(f.box.session),
          permissions: TRUSTED_PROJECT_PERMISSIONS_READER, inspectorFor: async () => f.inspector, nowMs: () => NOW,
        }).prepareExecutionResume(f.ids.projectId, { runId: f.input.runId, batchId: null });
        // This fixture authorizes only two total Attempts, both already consumed.
        // Recovery must settle occupancy without making an exhausted budget runnable.
        expect(resumable).toMatchObject({ kind: 'not_resumable', reason: 'budget_exhausted' });
      } else {
        expect(read()).toEqual({ status: 'pending' });
        expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_leases WHERE owner_id=?').get(f.input.identity.attemptId)).toEqual({ n: 3 });
      }
    } finally { f.box.close(); }
  }, 60000);


it('reuses a real retained worktree after the mount-local device changes without replacing its checkpoint', async () => {
  const f = await fixture();
  try {
    const service = createWorkspacePreparationService({ ...f.options, store: { ...f.store,
      recordCheckpoint(input, intent, kind, value) {
        if (kind === 'directory') {
          const identity = value as { device: string; inode: string; birthtimeNs: string };
          f.store.recordCheckpoint(input, intent, kind, { ...identity, device: String(BigInt(identity.device) + 1n) });
        } else f.store.recordCheckpoint(input, intent, kind, value);
      },
    } });
    const prepared = await service.prepare(f.input);
    expect(prepared.operation.status).toBe('succeeded');
    writeFileSync(join(f.token.canonicalPath, 'keep-local.txt'), 'preserve uncommitted bytes');
    const before = f.box.session.database.prepare("SELECT result_json FROM command_receipts WHERE principal_id='core-workspace-directory'").get();
    const replay = await f.service.prepare(f.input);
    expect(replay.operation.status).toBe('succeeded');
    expect(replay.workspace.headCommit).toBe(prepared.workspace.headCommit);
    expect(readFileSync(join(f.token.canonicalPath, 'keep-local.txt'), 'utf8')).toBe('preserve uncommitted bytes');
    expect(f.box.session.database.prepare("SELECT result_json FROM command_receipts WHERE principal_id='core-workspace-directory'").get()).toEqual(before);
  } finally { f.box.close(); }
}, 60000);
