import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCommandProcessAdapter } from '../../../../packages/core/src/adapters/process/command-process.ts';
import { deriveObservedRepoIdentity } from '../../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createSimpleGitCommitDriver } from '../../../../packages/core/src/adapters/fs/simple-git/git-commit-driver.ts';
import { createSimpleGitWorkspaceCommands } from '../../../../packages/core/src/adapters/fs/simple-git/workspace-commands.ts';
import { createGitCommitDriver } from '../../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import type { GitCommitDriver, GitCommitDriverSession } from '../../../../packages/core/src/ports/controlled-git-commit.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';
import { assertGitAvailable, commitAll, git, initGitRepo } from '../../../helpers/git-repo.ts';

/**
 * F-006 交付测试选择：每一项都必须指向真实测试入口；Phase 项只登记范围，
 * 不把本文件的局部通过解释成跨层通过。未在本 Task 执行的项明确保持 not_run。
 */
const verificationSelection = {
  task: [
    'test/modules/p09/f06/t006.test.ts',
    'test/modules/p09/f06/t001.test.ts',
    'test/modules/p09/f06/t004.test.ts',
    'test/modules/p09/f06/t005.test.ts',
  ],
  featureGates: [
    'typecheck: not_run (Core-managed Feature gate)',
    'build: not_run (Core-managed Feature gate)',
    'affected Git/worktree regression: not_run (Core-managed Feature gate)',
  ],
  phaseIntegration: [
    'SQLite operation/receipt: not_run',
    'Host assembly: not_run',
    'supervised process identity and stop: not_run',
    'concurrent Feature integration: not_run',
    'push failure recovery: not_run',
    'duplicate commandId: not_run',
    'conflict repair authorization: not_run',
    'cross-layer fault matrix: not_run',
    'Node 22/24/26 and macOS matrix: not_run except the current runtime check',
  ],
} as const;

const roots: string[] = [];
const identity = { name: 'ShipLoop Test', email: 'shiploop-test@example.invalid', confirmed: true as const };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function operation() {
  return { commandId: 'f006-command', operationId: 'f006-operation', admit() {} };
}

function makeFixture() {
  const box = createTempSandbox('shiploop-p09-f06-t006-');
  roots.push(box.path);
  const repo = join(box.path, 'repo');
  const bare = join(box.path, 'remote.git');
  initGitRepo(repo);
  initGitRepo(bare, { bare: true });
  writeFileSync(join(repo, 'tracked.txt'), 'base\n');
  const base = commitAll(repo, 'base', { home: box.path });
  git(['remote', 'add', 'origin', bare], repo, { home: box.path });
  git(['push', '--quiet', 'origin', 'main'], repo, { home: box.path });
  const common = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], repo, { home: box.path }).trim());
  const baseline = {
    repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: deriveObservedRepoIdentity(common),
    canonicalPath: realpathSync(repo), gitCommonDir: common, branch: 'main', baseCommit: base,
  } as const;
  return { box, repo, bare, common, base, baseline };
}

function open(kind: 'filesystem' | 'simple-git', baseline: Parameters<GitCommitDriver['open']>[0]): GitCommitDriverSession {
  const processes = createCommandProcessAdapter();
  const driver = kind === 'simple-git'
    ? createSimpleGitCommitDriver({ processes, confirmProcessIdentity: async value => ({ launchId: value.launchId }) })
    : createGitCommitDriver({ processes, confirmProcessIdentity: async value => ({ launchId: value.launchId }) });
  return driver.open(baseline, () => {});
}

function createRemoteAdvance(f: ReturnType<typeof makeFixture>): string {
  const advance = join(f.box.path, 'remote-advance');
  initGitRepo(advance);
  git(['remote', 'add', 'origin', f.bare], advance, { home: f.box.path });
  git(['fetch', '--quiet', 'origin', 'main'], advance, { home: f.box.path });
  git(['checkout', '--quiet', '-B', 'main', 'FETCH_HEAD'], advance, { home: f.box.path });
  writeFileSync(join(advance, 'remote-only.txt'), 'remote advance\n');
  const remoteCommit = commitAll(advance, 'remote advance', { home: f.box.path });
  git(['push', '--quiet', 'origin', 'main'], advance, { home: f.box.path });
  return remoteCommit;
}

afterEach(({ task }) => {
  if (task.result?.state === 'fail') {
    console.error('Retained F-006 Git diagnostics:', roots.splice(0));
    return;
  }
  while (roots.length) {
    const root = roots.pop()!;
    // A failed cleanup is a test failure, never silently ignored.
    if (existsSync(root)) rmSync(root, { recursive: true, force: false });
  }
});

describe('P09-6 F-006 local verification selection', () => {
  it('records only existing test targets and separates Task, Feature, and Phase evidence', () => {
    assertGitAvailable();
    for (const path of verificationSelection.task) expect(existsSync(path)).toBe(true);
    expect(verificationSelection.featureGates.every(value => value.includes('not_run'))).toBe(true);
    expect(verificationSelection.phaseIntegration.every(value => value.includes('not_run'))).toBe(true);
  });

  it.each(['filesystem', 'simple-git'] as const)('matches Port facts and delivery behavior on one isolated repository: %s', async kind => {
    const f = makeFixture();
    const session = open(kind, f.baseline);

    const cleanFacts = await session.facts();
    expect(cleanFacts.head).toBe(f.base);
    expect(cleanFacts.author).toEqual({ name: 'ShipLoop Test', email: 'shiploop-test@example.invalid' });
    expect(await session.branchHead!('main')).toBe(f.base);
    expect(await session.stagedPaths()).toEqual([]);
    expect(await session.unstagedPaths()).toEqual([]);
    expect(await session.remoteHead!('origin', 'main')).toBe(f.base);
    expect(await session.remoteIdentity!('origin')).toBe(hash(f.bare));

    writeFileSync(join(f.repo, 'tracked.txt'), 'dirty\n');
    writeFileSync(join(f.repo, 'untracked with spaces.txt'), 'untracked\n');
    expect(await session.unstagedPaths()).toEqual(['tracked.txt', 'untracked with spaces.txt']);
    await session.stage(['tracked.txt', 'untracked with spaces.txt']);
    expect(await session.stagedPaths()).toEqual(['tracked.txt', 'untracked with spaces.txt']);
    const treeBeforeCommit = await session.tree();
    const committed = await session.commit('shiploop f006 commit\n\nShipLoop-Operation: f006-operation\n', identity);
    expect(committed.exitCode).toBe(0);
    const afterCommit = await session.facts();
    expect(afterCommit.head).not.toBe(f.base);
    expect(afterCommit.message).toContain('ShipLoop-Operation: f006-operation');
    expect(afterCommit.author).toEqual({ name: identity.name, email: identity.email });
    expect(await session.branchHead!('main')).toBe(afterCommit.head);
    expect(await session.stagedPaths()).toEqual([]);
    expect(await session.unstagedPaths()).toEqual([]);
    expect(await session.isAncestor!(f.base, afterCommit.head)).toBe(true);
    expect(await session.mergeBase!(f.base, afterCommit.head)).toBe(f.base);
    expect(treeBeforeCommit).toBe(await session.tree());

    await session.pushCommit!('origin', 'main', afterCommit.head);
    expect(await session.remoteHead!('origin', 'main')).toBe(afterCommit.head);

    const remoteCommit = createRemoteAdvance(f);
    expect(remoteCommit).not.toBe(afterCommit.head);
    writeFileSync(join(f.repo, 'local-after-remote.txt'), 'retain local scene\n');
    await session.stage(['local-after-remote.txt']);
    const localCommit = await session.commit('local diverged commit', identity);
    expect(localCommit.exitCode).toBe(0);
    const localFactsBeforeRejectedPush = await session.facts();
    const rejected = await session.pushCommit!('origin', 'main', localFactsBeforeRejectedPush.head).catch(error => error);
    expect(rejected).toMatchObject({ exitCode: 1, stopConfirmed: true });
    expect(['remote_rejected', 'git_failed']).toContain(rejected.reason);
    expect(await session.facts()).toMatchObject({ head: localFactsBeforeRejectedPush.head });
    expect(readFileSync(join(f.repo, 'local-after-remote.txt'), 'utf8')).toContain('retain local scene');
  });

  it('covers real simple-git status, HEAD, branch, log, diff, worktree, fetch, and evidence correlation', async () => {
    const f = makeFixture();
    const commands = createSimpleGitWorkspaceCommands({
      baseline: f.baseline,
      processes: createCommandProcessAdapter(),
      confirmProcessIdentity: async value => ({ launchId: value.launchId }),
    });
    const op = operation();
    const status = await commands.status(op);
    const head = await commands.head(op);
    const branch = await commands.branch(op);
    const worktrees = await commands.worktrees(op);
    const log = await commands.log(op, f.base, 1);
    const diff = await commands.diff(op, f.base, f.base);
    for (const result of [status, head, branch, worktrees, log, diff]) {
      expect(result).toMatchObject({ commandId: op.commandId, operationId: op.operationId });
      expect(result.processes).toEqual([expect.objectContaining({ exitCode: 0, stopConfirmed: true })]);
    }
    expect(status.output).toBe('');
    expect(head.output.trim()).toBe(f.base);
    expect(branch.output.trim()).toBe('main');
    expect(worktrees.output).toContain(f.repo);
    expect(log.output.trim()).toBe(f.base);
    expect(diff.output).toBe('');

    const target = join(f.box.path, 'fetch-target');
    initGitRepo(target);
    writeFileSync(join(target, 'target.txt'), 'target\n');
    const targetHead = commitAll(target, 'target base', { home: f.box.path });
    git(['remote', 'add', 'origin', f.repo], target, { home: f.box.path });
    const targetCommon = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], target, { home: f.box.path }).trim());
    const targetBaseline = { ...f.baseline, canonicalPath: realpathSync(target), gitCommonDir: targetCommon,
      repoIdentity: deriveObservedRepoIdentity(targetCommon), baseCommit: targetHead };
    const targetCommands = createSimpleGitWorkspaceCommands({ baseline: targetBaseline, processes: createCommandProcessAdapter(),
      confirmProcessIdentity: async value => ({ launchId: value.launchId }) });
    const fetched = await targetCommands.fetchObject({ ...op, commandId: 'f006-fetch', operationId: 'f006-fetch-op' },
      { remote: 'origin', remoteIdentity: hash(f.repo), commit: f.base });
    expect(fetched.operation).toBe('fetch');
    expect(fetched.output.trim()).toBe(f.base);
  });

  it('retains conflict and cleanup boundaries as explicit selected regression targets', () => {
    expect(verificationSelection.task).toContain('test/modules/p09/f06/t004.test.ts');
    expect(verificationSelection.phaseIntegration).toContain('conflict repair authorization: not_run');
    expect(verificationSelection.phaseIntegration).toContain('push failure recovery: not_run');
  });
});
