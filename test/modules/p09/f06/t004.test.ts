import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, realpathSync, renameSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSimpleGitWorkspaceCommands } from '../../../../packages/core/src/adapters/fs/simple-git/workspace-commands.ts';
import { createSimpleGitFeatureWorktreePreparer, createSimpleGitWorkspaceInspector, createSimpleGitFeatureWorktreeCleaner } from '../../../../packages/core/src/adapters/fs/simple-git/workspace-adapters.ts';
import { createSimpleGitCommitDriver } from '../../../../packages/core/src/adapters/fs/simple-git/git-commit-driver.ts';
import { GIT_PUBLIC_METADATA_CLAIM_FILE } from '../../../../packages/core/src/ports/git-public-metadata-lock.ts';
import { createRecoveryGitReader } from '../../../../packages/core/src/adapters/fs/recovery-git-reader.ts';
import type { WorkspaceCleanerCheckpoint } from '../../../../packages/core/src/ports/workspace-cleaner.ts';
import type { WorkspacePreparationCheckpoint } from '../../../../packages/core/src/ports/workspace-preparation.ts';
import type { CommandProcessPort } from '../../../../packages/core/src/ports/command-process.ts';
import { createCommandProcessAdapter } from '../../../../packages/core/src/adapters/process/command-process.ts';

const dispatches = vi.hoisted(() => ({ count: 0 }));
vi.mock('simple-git', async importOriginal => {
  const actual = await importOriginal<typeof import('simple-git')>();
  return { ...actual, simpleGit: (...args: Parameters<typeof actual.simpleGit>) => {
    dispatches.count++;
    return actual.simpleGit(...args);
  } };
});
import {
  computeCoveredInputDigest,
  createIntegrationExecutionPlan,
} from '../../../../packages/core/src/ports/integration-execution-plan.ts';
import { deriveObservedRepoIdentity } from '../../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createSimpleGitIntegrationWorkspace as createIntegrationGitWorkspace } from '../../../../packages/core/src/adapters/fs/simple-git/workspace-adapters.ts';

const roots: string[] = [];
const SHA = /^[0-9a-f]{40}$/;
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8', env: {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  } }).trim();
}
function commit(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, ['add', file]);
  git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', message]);
  const sha = git(cwd, ['rev-parse', 'HEAD']);
  expect(SHA.test(sha)).toBe(true);
  return sha;
}
function fixture(conflict = false, processes?: CommandProcessPort) {
  const root = mkdtempSync(join(tmpdir(), 'shiploop-p05-7-f003-'));
  roots.push(root);
  const repo = join(realpathSync(root), 'source');
  execFileSync('/usr/bin/git', ['init', '-q', '-b', 'main', repo], { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
  commit(repo, 'base.txt', 'base\n', 'base');
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', '-b', 'feature-a']);
  const a = commit(repo, conflict ? 'shared.txt' : 'a.txt', conflict ? 'a\n' : 'a\n', 'feature a');
  git(repo, ['checkout', '-q', base]);
  git(repo, ['checkout', '-q', '-b', 'feature-b']);
  const b = commit(repo, conflict ? 'shared.txt' : 'b.txt', conflict ? 'b\n' : 'b\n', 'feature b');
  git(repo, ['checkout', '-q', 'main']);
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const repoIdentity = deriveObservedRepoIdentity(common);
  const approvedInputs = [{ inputId: 'input-a', digest: digest(a) }, { inputId: 'input-b', digest: digest(b) }];
  const plan = createIntegrationExecutionPlan({
    projectId: 'project-1', phaseId: 'phase-1', batchId: 'batch-1', runId: 'run-1', successorFeatureId: 'feature-c',
    target: { baseCommit: base, repoIdentity, canonicalPath: repo, gitCommonDir: common },
    predecessors: [
      { projectId: 'project-1', phaseId: 'phase-1', batchId: 'batch-1', runId: 'run-1', featureId: 'feature-a', dependencyPassed: true,
        delivery: { commitSha: a, repoIdentity, inputDigest: computeCoveredInputDigest([approvedInputs[0]!]), evidenceId: 'e-a', evidenceDigest: digest('e-a') }, coveredInputIds: ['input-a'] },
      { projectId: 'project-1', phaseId: 'phase-1', batchId: 'batch-1', runId: 'run-1', featureId: 'feature-b', dependencyPassed: true,
        delivery: { commitSha: b, repoIdentity, inputDigest: computeCoveredInputDigest([approvedInputs[1]!]), evidenceId: 'e-b', evidenceDigest: digest('e-b') }, coveredInputIds: ['input-b'] },
    ],
    approvedInputs, mergeOrder: ['feature-a', 'feature-b'], verificationScope: ['typecheck'], integrationResult: null,
  });
  const integrationPath = join(realpathSync(root), 'integration');
  const workspace = createIntegrationGitWorkspace({ commandProcess: processes, confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) });
  return { root, repo, common, base, a, b, plan, integrationPath, workspace };
}

afterEach(({ task }) => {
  // Unexpected failures retain the repositories for diagnosis.
  if (task.result?.state === 'fail') { console.error('Retained Git fixtures:', roots.splice(0)); return; }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('simple-git workspace Port regression', () => {
  it('[case:integration-clean-merge-preserves-source] creates an owned detached workspace and merges frozen inputs in order', async () => {
    const f = fixture();
    const beforeRefs = git(f.repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const beforeIndex = digest(Buffer.from(readFileSync(join(f.repo, '.git', 'index'))));
    const prepared = await f.workspace.prepare({ plan: f.plan, integrationPath: f.integrationPath,
      owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true } });
    expect(prepared.status).toBe('ready');
    expect(prepared.workspace?.ownerId).toBe('owner-1');
    const merged = await f.workspace.merge(prepared.workspace!);
    expect(merged.status).toBe('succeeded');
    expect(merged.steps.map(step => step.inputSha)).toEqual([f.a, f.b]);
    expect(merged.steps.every(step => step.parents.includes(step.parentBefore))).toBe(true);
    expect(readFileSync(join(f.integrationPath, 'a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(f.integrationPath, 'b.txt'), 'utf8')).toBe('b\n');
    expect(git(f.repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(beforeRefs);
    expect(digest(Buffer.from(readFileSync(join(f.repo, '.git', 'index'))))).toBe(beforeIndex);
    const cleaned = await f.workspace.cleanup(merged.workspace!);
    expect(cleaned.status).toBe('cleaned');
    expect(existsSync(f.integrationPath)).toBe(false);
  });

  it('[case:integration-conflict-retains-owned-workspace] blocks on an unresolved merge and never auto-resolves or cleans it', async () => {
    const f = fixture(true);
    const prepared = await f.workspace.prepare({ plan: f.plan, integrationPath: f.integrationPath,
      owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true } });
    const merged = await f.workspace.merge(prepared.workspace!);
    expect(merged.status).toBe('blocked');
    expect(merged.reason).toBe('merge_conflict');
    expect(git(f.integrationPath, ['ls-files', '-u'])).not.toBe('');
    expect(readFileSync(join(f.integrationPath, 'shared.txt'), 'utf8')).toContain('<<<<<<<');
    const cleanup = await f.workspace.cleanup(merged.workspace!);
    expect(cleanup.status).toBe('blocked');
    expect(cleanup.reason).toBe('workspace_not_clean');
    expect(existsSync(f.integrationPath)).toBe(true);
  });

  it('[case:integration-lock-and-missing-input-retain-facts] blocks on a native lock or missing approved object without destructive recovery', async () => {
    const locked = fixture();
    writeFileSync(join(locked.repo, '.git', 'index.lock'), 'held');
    const lockedResult = await locked.workspace.prepare({ plan: locked.plan, integrationPath: locked.integrationPath,
      owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true } });
    expect(lockedResult.status).toBe('blocked');
    expect(lockedResult.reason).toBe('git_lock_present');
    rmSync(join(locked.repo, '.git', 'index.lock'));

    const missing = fixture();
    const missingPlan = { ...missing.plan, predecessors: missing.plan.predecessors.map((item, index) => index === 0
      ? { ...item, delivery: item.delivery ? { ...item.delivery, commitSha: 'f'.repeat(40) } : null } : item) };
    const prepared = await missing.workspace.prepare({ plan: missingPlan, integrationPath: missing.integrationPath,
      owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true } });
    expect(prepared.status).toBe('ready');
    const merged = await missing.workspace.merge(prepared.workspace!);
    expect(merged.status).toBe('blocked');
    expect(merged.reason).toBe('input_missing');
    expect(existsSync(missing.integrationPath)).toBe(true);
  });

  it('[case:integration-already-included-is-deterministic] records an already included predecessor without inventing a merge commit', async () => {
    const f = fixture();
    git(f.repo, ['checkout', '-q', 'feature-a']);
    const source = createIntegrationExecutionPlan({
      projectId: f.plan.projectId, phaseId: f.plan.phaseId, batchId: f.plan.batchId, runId: f.plan.runId,
      successorFeatureId: f.plan.successorFeatureId, target: { ...f.plan.target, baseCommit: f.a },
      predecessors: f.plan.predecessors, approvedInputs: f.plan.approvedInputs,
      mergeOrder: f.plan.mergeOrder, verificationScope: f.plan.verificationScope, integrationResult: null,
    });
    const prepared = await f.workspace.prepare({ plan: source, integrationPath: f.integrationPath,
      owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true } });
    expect(prepared.status).toBe('ready');
    expect(prepared.workspace?.workspaceId).toBe(source.integrationId);
    const merged = await f.workspace.merge(prepared.workspace!);
    expect(merged.status).toBe('succeeded');
    expect(merged.steps[0]).toMatchObject({ featureId: 'feature-a', inputSha: f.a, commitSha: f.a, status: 'already_included' });
    expect(merged.steps[1]).toMatchObject({ featureId: 'feature-b', inputSha: f.b, status: 'succeeded' });
    expect(merged.steps[0]?.parents).toEqual([git(f.integrationPath, ['rev-parse', `${f.a}^`])]);
    expect(git(f.integrationPath, ['rev-parse', 'HEAD'])).toBe(merged.workspace?.currentHead);
    expect(git(f.repo, ['rev-parse', 'HEAD'])).toBe(f.a);
    const cleaned = await f.workspace.cleanup(merged.workspace!);
    expect(cleaned.status).toBe('cleaned');
  });
  it('[case:integration-rejects-dirty-source] blocks before creating an integration worktree', async () => {
    const dirty = fixture();
    writeFileSync(join(dirty.repo, 'untracked.txt'), 'dirty\n');
    const dirtyResult = await dirty.workspace.prepare({ plan: dirty.plan, integrationPath: dirty.integrationPath,
      owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true } });
    expect(dirtyResult.status).toBe('blocked');
    expect(dirtyResult.reason).toBe('source_dirty');
    expect(existsSync(dirty.integrationPath)).toBe(false);

  });

  it('[case:integration-frozen-base-after-source-advance] excludes later source commits and preserves the checkout', async () => {
    const drift = fixture();
    const advanced = commit(drift.repo, 'drift.txt', 'drift\n', 'drift');
    const beforeRefs = git(drift.repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const beforeIndex = digest(readFileSync(join(drift.repo, '.git', 'index')));
    const driftResult = await drift.workspace.prepare({ plan: drift.plan, integrationPath: drift.integrationPath,
      owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true } });
    expect(driftResult.status).toBe('ready');
    expect(git(drift.integrationPath, ['rev-parse', 'HEAD'])).toBe(drift.base);
    const merged = await drift.workspace.merge(driftResult.workspace!);
    expect(merged.status).toBe('succeeded');
    expect(existsSync(join(drift.integrationPath, 'drift.txt'))).toBe(false);
    expect(readFileSync(join(drift.integrationPath, 'a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(drift.integrationPath, 'b.txt'), 'utf8')).toBe('b\n');
    expect(git(drift.repo, ['rev-parse', 'HEAD'])).toBe(advanced);
    expect(readFileSync(join(drift.repo, 'drift.txt'), 'utf8')).toBe('drift\n');
    expect(git(drift.repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(beforeRefs);
    expect(digest(readFileSync(join(drift.repo, '.git', 'index')))).toBe(beforeIndex);
    expect((await drift.workspace.cleanup(merged.workspace!)).status).toBe('cleaned');
  });
});


function featureFixture() {
  const f = fixture();
  const baseline = { repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: deriveObservedRepoIdentity(f.common),
    canonicalPath: f.integrationPath, gitCommonDir: f.common, branch: 'shiploop/authorized', baseCommit: f.base };
  const binding = { id: 'binding', projectId: 'project', canonicalPath: f.repo, gitCommonDir: f.common,
    repoIdentity: baseline.repoIdentity, revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 };
  const checkpoint: WorkspacePreparationCheckpoint = {
    directoryIdentity: null, expectedHead: f.base, unfinishedProcesses: [],
    recordDirectory(value) { Object.assign(checkpoint, { directoryIdentity: value }); },
    recordProcess(value) { Object.assign(checkpoint, { unfinishedProcesses: [...checkpoint.unfinishedProcesses, value] }); },
    recordStop(value) { Object.assign(checkpoint, { unfinishedProcesses: checkpoint.unfinishedProcesses.filter(p => p.launchId !== value.launchId) }); },
  };
  const confirmProcessIdentity = async (identity: { launchId: string }) => ({ launchId: identity.launchId });
  const inspector = createSimpleGitWorkspaceInspector({ authorizedRoots: [realpathSync(f.root)], confirmProcessIdentity });
  const preparer = createSimpleGitFeatureWorktreePreparer({ inspector, confirmProcessIdentity });
  const prepare = () => preparer.prepare(binding, baseline, 'authorized-operation', () => {}, checkpoint);
  return { ...f, baseline, binding, checkpoint, preparer, prepare, inspector, confirmProcessIdentity };
}

it('creates and reuses only the authorized branch/base/path and preserves dirty source and progress', async () => {
  const f = featureFixture();
  writeFileSync(join(f.repo, 'base.txt'), 'source progress\n');
  const index = readFileSync(join(f.common, 'index'));
  const before = dispatches.count;
  expect(await f.prepare()).toMatchObject({ reason: null, isolated: false });
  expect(dispatches.count).toBeGreaterThan(before);
  expect(git(f.integrationPath, ['branch', '--show-current'])).toBe(f.baseline.branch);
  expect(git(f.integrationPath, ['rev-parse', 'HEAD'])).toBe(f.base);
  writeFileSync(join(f.integrationPath, 'local.txt'), 'keep progress');
  expect(await f.prepare()).toMatchObject({ reason: null, isolated: false });
  expect(readFileSync(join(f.integrationPath, 'local.txt'), 'utf8')).toBe('keep progress');
  expect(readFileSync(join(f.repo, 'base.txt'), 'utf8')).toBe('source progress\n');
  expect(readFileSync(join(f.common, 'index'))).toEqual(index);
  expect(f.checkpoint.unfinishedProcesses).toEqual([]);
});

it.each(['id', 'revision', 'identity', 'common'] as const)('rejects mismatched repository binding %s before creating a branch or directory', async kind => {
  const f = featureFixture();
  const binding = { ...f.binding, ...(kind === 'id' ? { id: 'foreign' } : kind === 'revision' ? { bindingRevision: 2 }
    : kind === 'identity' ? { repoIdentity: 'foreign' } : { gitCommonDir: f.common + '-foreign' }) };
  const outcome = await f.preparer.prepare(binding, f.baseline, 'operation', () => {}, f.checkpoint);
  expect(outcome).toMatchObject({ inspection: null, reason: 'repository_binding_mismatch' });
  expect(existsSync(f.integrationPath)).toBe(false);
  expect(git(f.repo, ['for-each-ref', '--format=%(refname)'])).not.toContain(f.baseline.branch);
});

it.each(['branch', 'path', 'baseline', 'identity'] as const)('retains the scene when the authorized %s conflicts', async kind => {
  const f = featureFixture();
  if (kind === 'branch') git(f.repo, ['branch', f.baseline.branch, f.base]);
  if (kind === 'path') { execFileSync('/bin/mkdir', [f.integrationPath]); writeFileSync(join(f.integrationPath, 'sentinel'), 'keep'); }
  if (kind === 'baseline') { expect((await f.prepare()).reason).toBeNull(); git(f.integrationPath, ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '--allow-empty', '-m', 'external']); }
  if (kind === 'identity') { Object.assign(f.baseline, { repoIdentity: 'foreign' }); Object.assign(f.binding, { repoIdentity: 'foreign' }); }
  const result = await f.prepare();
  expect(result.inspection).toBeNull();
  expect(result.reason).toBe({ branch: 'branch_conflict', path: 'directory_conflict', baseline: 'unexpected_head', identity: 'repo_identity_changed' }[kind]);
  if (kind === 'path') expect(readFileSync(join(f.integrationPath, 'sentinel'), 'utf8')).toBe('keep');
  if (kind === 'baseline') expect(git(f.integrationPath, ['log', '-1', '--format=%s'])).toBe('external');
});

const prepareInput = (f: ReturnType<typeof fixture>) => ({ plan: f.plan, integrationPath: f.integrationPath,
  owner: { ownerId: 'owner-1', ownerVersion: 1 }, gitIdentity: { name: 'ShipLoop', email: 'shiploop@example.test', confirmed: true as const } });

it('refuses cleanup with a foreign owner, dirty contents, changed HEAD or changed repository identity', async () => {
  const f = fixture();
  const prepared = await f.workspace.prepare(prepareInput(f));
  const merged = await f.workspace.merge(prepared.workspace!);
  expect(merged.status).toBe('succeeded');
  expect((await f.workspace.cleanup({ ...merged.workspace!, ownerVersion: 2 })).reason).toBe('workspace_not_owned');
  writeFileSync(join(f.integrationPath, 'local'), 'keep');
  expect((await f.workspace.cleanup(merged.workspace!)).reason).toBe('workspace_not_clean');
  rmSync(join(f.integrationPath, 'local'));
  git(f.integrationPath, ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '--allow-empty', '-m', 'external']);
  expect((await f.workspace.cleanup(merged.workspace!)).reason).toBe('workspace_head_drift');
  expect(existsSync(f.integrationPath)).toBe(true);
});

it('resumes after a persisted step without replaying that merge', async () => {
  const f = fixture();
  const input = prepareInput(f);
  let saved: import('../../../../packages/core/src/ports/integration-workspace.ts').IntegrationWorkspaceHandle | undefined;
  const prepared = await f.workspace.prepare({ ...input, onStep(value) { saved = value; throw new Error('receipt interrupted'); } });
  const interrupted = await f.workspace.merge(prepared.workspace!);
  expect(interrupted.status).toBe('blocked');
  expect(saved?.steps).toHaveLength(1);
  const restored = createIntegrationGitWorkspace({ confirmProcessIdentity: async identity => identity });
  expect((await restored.resume!(input, saved!)).status).toBe('ready');
  const completed = await restored.merge(saved!);
  expect(completed.status).toBe('succeeded');
  expect(completed.steps.map(step => step.inputSha)).toEqual([f.a, f.b]);
  expect(completed.steps[0]).toEqual(saved!.steps[0]);
});

it('keeps the metadata lease and workspace when a merge stop is unknown', async () => {
  const real = createCommandProcessAdapter();
  const processes: CommandProcessPort = { async start(request, confirm, signal) {
    const handle = await real.start(request, confirm, signal);
    if (!request.argv.includes('merge')) return handle;
    return { ...handle, result: handle.result.then(value => ({ ...value, stop: { confirmed: false } })), stopped: Promise.resolve({ confirmed: false }) };
  } };
  const f = fixture(false, processes);
  const prepared = await f.workspace.prepare(prepareInput(f));
  const merged = await f.workspace.merge(prepared.workspace!);
  expect(merged).toMatchObject({ status: 'unknown', reason: 'stop_unconfirmed', details: { stopConfirmed: false } });
  expect(existsSync(join(f.common, GIT_PUBLIC_METADATA_CLAIM_FILE))).toBe(true);
  expect(existsSync(f.integrationPath)).toBe(true);
  expect((await f.workspace.cleanup(merged.workspace!)).status).toBe('blocked');
  expect(git(f.integrationPath, ['rev-parse', '--verify', 'MERGE_HEAD'])).toBe(f.a);
});


it('returns correlated status/HEAD/branch/log/diff/worktree facts without changing source state', async () => {
  const f = fixture();
  const commands = createSimpleGitWorkspaceCommands({ baseline: { repositoryBindingId: 'binding', repositoryBindingRevision: 1,
    repoIdentity: deriveObservedRepoIdentity(f.common), canonicalPath: f.repo, gitCommonDir: f.common, branch: 'main', baseCommit: f.base },
    processes: createCommandProcessAdapter(), confirmProcessIdentity: async identity => identity });
  const operation = { commandId: 'command', operationId: 'operation', admit() {} };
  const refs = git(f.repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const index = readFileSync(join(f.common, 'index'));
  const results = [await commands.status(operation), await commands.head(operation), await commands.branch(operation),
    await commands.worktrees(operation), await commands.log(operation, f.a, 2), await commands.diff(operation, f.base, f.a)];
  expect(results.map(value => value.operation)).toEqual(['status', 'head', 'branch', 'worktrees', 'log', 'diff']);
  for (const result of results) expect(result).toMatchObject({ commandId: 'command', operationId: 'operation',
    processes: expect.arrayContaining([expect.objectContaining({ launchId: expect.any(String), exitCode: 0, stopConfirmed: true })]) });
  expect(results[0].output).toBe('');
  expect(results[1].output.trim()).toBe(f.base);
  expect(results[2].output.trim()).toBe('main');
  expect(results[3].output).toContain('worktree ' + f.repo);
  expect(results[4].output).toContain(f.a);
  expect(results[5].output).toContain('a.txt');
  expect(git(f.repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(refs);
  expect(readFileSync(join(f.common, 'index'))).toEqual(index);
});

it('fetches only an authorized frozen object without moving refs, HEAD, index or FETCH_HEAD', async () => {
  const f = fixture();
  const target = join(realpathSync(f.root), 'fetch-target');
  execFileSync('/usr/bin/git', ['init', '-q', '-b', 'main', target]);
  const base = commit(target, 'local.txt', 'local', 'local');
  const common = join(target, '.git');
  git(target, ['remote', 'add', 'origin', f.repo]);
  git(target, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/unauthorized/*']);
  writeFileSync(join(common, 'FETCH_HEAD'), 'keep previous fetch evidence\n');
  const refs = git(target, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const index = readFileSync(join(common, 'index'));
  const requests: import('../../../../packages/core/src/ports/command-process.ts').CommandProcessRequest[] = [];
  const real = createCommandProcessAdapter();
  const commands = createSimpleGitWorkspaceCommands({ baseline: { repositoryBindingId: 'binding', repositoryBindingRevision: 1,
    repoIdentity: deriveObservedRepoIdentity(common), canonicalPath: target, gitCommonDir: common, branch: 'main', baseCommit: base },
    processes: { async start(request, confirm, signal) { requests.push(request); return real.start(request, confirm, signal); } },
    confirmProcessIdentity: async identity => identity });
  const op = { commandId: 'fetch-command', operationId: 'fetch-operation', admit() {} };
  await expect(commands.fetchObject(op, { remote: 'origin', remoteIdentity: digest('foreign'), commit: f.a }))
    .rejects.toMatchObject({ reason: 'fetch_remote_changed', operationId: op.operationId, commandId: op.commandId });
  expect(requests.some(value => value.argv.includes('fetch'))).toBe(false);
  const result = await commands.fetchObject(op, { remote: 'origin', remoteIdentity: digest(f.repo), commit: f.a });
  expect(result).toMatchObject({ operation: 'fetch', commandId: op.commandId, operationId: op.operationId });
  expect(result.processes.every(value => value.stopConfirmed)).toBe(true);
  const request = requests.find(value => value.argv.includes('fetch'))!;
  expect(request.argv).toContain('--no-write-fetch-head');
  expect(request.argv).toContain('--refmap=');
  expect(request.argv.slice(-3)).toEqual(['--', f.repo, f.a]);
  expect(git(target, ['cat-file', '-t', f.a])).toBe('commit');
  expect(git(target, ['rev-parse', 'HEAD'])).toBe(base);
  expect(git(target, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(refs);
  expect(readFileSync(join(common, 'index'))).toEqual(index);
  expect(readFileSync(join(common, 'FETCH_HEAD'), 'utf8')).toBe('keep previous fetch evidence\n');
  expect(readFileSync(join(target, 'local.txt'), 'utf8')).toBe('local');
});


it('cleans Feature worktrees only with current gates and stopped writers; reconciles removal without re-deleting', async () => {
  const f = featureFixture();
  expect((await f.prepare()).reason).toBeNull();
  const inspection = await f.inspector.inspect(f.baseline);
  const expected = { headCommit: f.base, codeDigest: inspection.codeDigest, ignoredDigest: inspection.ignoredDigest };
  const cleaner = createSimpleGitFeatureWorktreeCleaner({ inspector: f.inspector, confirmProcessIdentity: f.confirmProcessIdentity });
  const checkpoint: WorkspaceCleanerCheckpoint = { verified: null, unfinishedProcesses: [],
    recordVerified(value) { Object.assign(checkpoint, { verified: value }); },
    recordProcess(value) { Object.assign(checkpoint, { unfinishedProcesses: [...checkpoint.unfinishedProcesses, value] }); },
    recordStop(value) { Object.assign(checkpoint, { unfinishedProcesses: checkpoint.unfinishedProcesses.filter(item => item.launchId !== value.launchId) }); },
  };
  const clean = (reason: string | null) => cleaner.clean(f.binding, f.baseline, expected, { fence() {}, authorize: () => reason }, checkpoint);
  expect(await clean('release_evidence_missing')).toMatchObject({ removed: false, reason: 'release_evidence_missing' });
  expect(existsSync(f.integrationPath)).toBe(true);
  const writer = { launchId: 'unfinished', pid: 1, processGroupId: 1, startTime: 'test' };
  checkpoint.recordProcess(writer);
  expect(await clean(null)).toMatchObject({ removed: false, isolated: true, reason: 'previous_git_stop_unconfirmed' });
  expect(existsSync(f.integrationPath)).toBe(true);
  checkpoint.recordStop(writer);
  writeFileSync(join(f.integrationPath, 'untracked'), 'retain');
  expect((await clean(null)).removed).toBe(false);
  expect(readFileSync(join(f.integrationPath, 'untracked'), 'utf8')).toBe('retain');
  rmSync(join(f.integrationPath, 'untracked'));
  expect(await clean(null)).toMatchObject({ removed: true, recovered: false, reason: null });
  expect(await clean(null)).toMatchObject({ removed: true, recovered: true, reason: null });
  expect(git(f.repo, ['rev-parse', 'refs/heads/' + f.baseline.branch])).toBe(f.base);
  expect(checkpoint.unfinishedProcesses).toEqual([]);
});

it('uses the existing RecoveryGitReader with the simple-git driver and never takes over locks', async () => {
  const f = featureFixture();
  expect((await f.prepare()).reason).toBeNull();
  const reader = createRecoveryGitReader({ driverFor: () => createSimpleGitCommitDriver({
    processes: createCommandProcessAdapter(), confirmProcessIdentity: f.confirmProcessIdentity }) });
  const privateDir = git(f.integrationPath, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const lock = join(privateDir, 'index.lock');
  writeFileSync(lock, 'owned by other process');
  expect(await reader.locks(f.baseline)).toContain('worktree:index.lock');
  expect((await reader.facts('project', f.baseline)).head).toBe(f.base);
  expect(await reader.isAncestor('project', f.baseline, f.base, f.a)).toBe(true);
  expect(readFileSync(lock, 'utf8')).toBe('owned by other process');
  expect(git(f.integrationPath, ['rev-parse', 'HEAD'])).toBe(f.base);
});


it('keeps the admitted merge order and fixed SHA when the caller later changes its input object', async () => {
  const f = fixture();
  const input = prepareInput(f);
  const prepared = await f.workspace.prepare(input);
  Object.assign(input.plan, { mergeOrder: [...input.plan.mergeOrder].reverse() });
  Object.assign(input.plan, { predecessors: input.plan.predecessors.map(value => ({ ...value, delivery: value.delivery ? { ...value.delivery, commitSha: f.base } : null })) });
  const merged = await f.workspace.merge(prepared.workspace!);
  expect(merged.status).toBe('succeeded');
  expect(merged.steps.map(value => value.inputSha)).toEqual([f.a, f.b]);
});


it.each(['merge', 'cleanup'] as const)('rejects repository entity replacement before %s and retains the owned worktree', async phase => {
  const f = fixture();
  const prepared = await f.workspace.prepare(prepareInput(f));
  const workspace = phase === 'cleanup' ? (await f.workspace.merge(prepared.workspace!)).workspace! : prepared.workspace!;
  renameSync(f.common, f.common + '-retained');
  cpSync(f.common + '-retained', f.common, { recursive: true });
  const result = await f.workspace[phase](workspace);
  expect(result).toMatchObject({ status: 'blocked', reason: 'repo_identity_changed' });
  expect(existsSync(f.integrationPath)).toBe(true);
  expect(existsSync(f.common + '-retained')).toBe(true);
});

it.each(['stop', 'result-lost', 'launch-lost', 'output'] as const)('preserves correlation and refuses uncertain or malformed command result: %s', async fault => {
  const f = fixture();
  const real = createCommandProcessAdapter();
  const commands = createSimpleGitWorkspaceCommands({ baseline: { repositoryBindingId: 'binding', repositoryBindingRevision: 1,
    repoIdentity: deriveObservedRepoIdentity(f.common), canonicalPath: f.repo, gitCommonDir: f.common, branch: 'main', baseCommit: f.base },
    confirmProcessIdentity: async identity => identity,
    processes: { async start(request, confirm, signal) {
      if (fault === 'launch-lost') throw new Error('lost supervisor');
      const handle = await real.start(request, confirm, signal);
      if (fault === 'stop') return { ...handle, stopped: Promise.resolve({ confirmed: false }) };
      if (fault === 'result-lost') return { ...handle, result: handle.result.then(() => { throw new Error('lost result'); }) };
      return { ...handle, output: (async function* () { for await (const _event of handle.output) {} yield { stream: 'stdout' as const, bytes: Buffer.from([255, 0]) }; })() };
    } } });
  await expect(commands.status({ commandId: 'command', operationId: 'operation', admit() {} })).rejects.toMatchObject({
    commandId: 'command', operationId: 'operation', reason: fault === 'output' ? 'invalid_git_output' : 'stop_unconfirmed',
    stopConfirmed: fault === 'output',
  });
  expect(git(f.repo, ['rev-parse', 'HEAD'])).toBe(f.base);
});


it.each(['merge', 'commit'] as const)('retains the pending merge and diagnostics on %s failure', async failure => {
  const real = createCommandProcessAdapter();
  const processes: CommandProcessPort = { async start(request, confirm, signal) {
    const handle = await real.start(request, confirm, signal);
    return failure === 'merge' && request.argv.includes('merge')
      ? { ...handle, result: handle.result.then(value => ({ ...value, exitCode: 1 })) } : handle;
  } };
  const f = fixture(false, processes);
  if (failure === 'commit') writeFileSync(join(f.common, 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const prepared = await f.workspace.prepare(prepareInput(f));
  const failed = await f.workspace.merge(prepared.workspace!);
  expect(failed).toMatchObject({ status: 'blocked', reason: 'merge_failed' });
  expect(failed.steps).toEqual([]);
  expect(git(f.integrationPath, ['rev-parse', 'HEAD'])).toBe(f.base);
  expect(git(f.integrationPath, ['rev-parse', '--verify', 'MERGE_HEAD'])).toBe(f.a);
  expect(git(f.integrationPath, ['diff', '--cached', '--name-only'])).toContain('a.txt');
  expect((await f.workspace.cleanup(failed.workspace!)).status).toBe('blocked');
  expect(existsSync(f.integrationPath)).toBe(true);
  expect(readFileSync(join(f.integrationPath, 'a.txt'), 'utf8')).toBe('a\n');
});
