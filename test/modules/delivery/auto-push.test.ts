import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openBindingFixture } from '../../helpers/p03-6/input-binding-fixture.ts';
import { autoPushVerifiedCommit } from '../../../packages/core/src/adapters/sqlite/auto-push.js';
import { createGitCommitDriver } from '../../../packages/core/src/adapters/fs/git-commit-driver.js';
import { validateDeliveryPolicySection, resolveDeliveryPolicyForUse } from '../../../packages/core/src/ports/delivery-policy.js';
import { GitCommitProcessError } from '../../../packages/core/src/ports/controlled-git-commit.js';

it('validates explicit push policy; URL remotes and non-booleans are rejected', () => {
  expect(validateDeliveryPolicySection({ auto_push: true, push_remote: 'origin' }, { operation: 'test' }, 'policy'))
    .toEqual({ auto_push: true, push_remote: 'origin' });
  expect(() => validateDeliveryPolicySection({ auto_push: 'true' }, { operation: 'test' }, 'policy')).toThrow();
  expect(() => validateDeliveryPolicySection({ push_remote: 'https://example.com' }, { operation: 'test' }, 'policy')).toThrow();
  expect(resolveDeliveryPolicyForUse({ commitMode: 'task_and_feature',
    gitIdentity: { name: 'Test', email: 'test@example.com', confirmed: true }, auto_push: true, push_remote: 'origin' }))
    .toMatchObject({ status: 'ready', policy: { auto_push: true, push_remote: 'origin' } });
});

it('reports a retry stopped by the shared Git budget without waiting or hiding the connection failure', async () => {
  const f = await openBindingFixture();
  try {
    let reads = 0;
    await expect(autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'budget-ended', boundary: 'task', branch: 'test', commit: 'a'.repeat(40), policy: { auto_push: true },
      assertCurrent() {}, driver: { remoteIdentity: async () => 'a'.repeat(64),
        remainingBudgetMs: () => 0, remoteHead: async () => { reads++; throw new GitCommitProcessError(reads === 1 ? 'connection_failed' : 'git_budget_exhausted', true, 128); },
        pushCommit: async () => { throw new Error('No write is allowed'); },
      } as any })).rejects.toMatchObject({ details: { causeReason: 'connection_failed', retryAttempts: 0,
        retryLimit: 5, retryStoppedBy: 'git_budget_exhausted', remainingBudgetMs: 0 } });
    expect(reads).toBe(1);
  } finally { f.close(); }
});

it('preserves the first push failure alongside the final failure after retry', async () => {
  const f = await openBindingFixture();
  try {
    let reads = 0;
    await expect(autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'mixed-retry-failures', boundary: 'task', branch: 'test', commit: 'a'.repeat(40),
      policy: { auto_push: true }, assertCurrent() {}, driver: {
        remoteIdentity: async () => 'a'.repeat(64), waitForRetry: async () => {},
        remoteHead: async () => { throw new GitCommitProcessError(++reads === 1 ? 'dns_failed' : 'authentication_failed', true, 128); },
        pushCommit: async () => { throw new Error('must not push without remote observation'); },
      } as any })).rejects.toMatchObject({ details: {
        firstCauseReason: 'dns_failed', causeReason: 'authentication_failed', retryAttempts: 1, retryStoppedBy: 'not_retryable',
      } });
    expect(reads).toBe(2);
  } finally { f.close(); }
});

it('pushes an exact verified SHA to a local bare remote and replays the durable acknowledgement', async () => {
  const f = await openBindingFixture();
  try {
    const cwd = f.workspace.canonicalPath;
    const git = (args: string[]) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const remote = join(f.box.root, 'remote.git');
    git(['init', '--bare', remote]);
    git(['remote', 'add', 'push-test', remote]);
    const branch = git(['symbolic-ref', '--short', 'HEAD']);
    const commit = git(['rev-parse', 'HEAD']);
    const binding = f.workspace.binding;
    const driver = createGitCommitDriver({ confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) }).open({
      repositoryBindingId: binding.id, repositoryBindingRevision: binding.bindingRevision,
      repoIdentity: binding.repoIdentity, canonicalPath: cwd, gitCommonDir: binding.gitCommonDir!, branch, baseCommit: commit,
    }, () => {});
    const input = { session: f.session, projectId: f.projectId, runId: f.runId, operationId: 'verified-commit-1',
      boundary: 'task' as const, branch, commit, policy: { auto_push: true, push_remote: 'push-test' }, driver, assertCurrent() {} };
    let pushes = 0;
    await autoPushVerifiedCommit({ ...input, driver: { ...driver, async pushCommit(...args) {
      pushes++;
      await driver.pushCommit!(...args);
      throw new GitCommitProcessError('timeout', true);
    } } });
    expect(f.session.database.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'succeeded' });
    await autoPushVerifiedCommit({ ...input, driver: { ...driver, async pushCommit() {
      pushes++; throw new Error('must reconcile existing remote SHA');
    } } });
    expect(pushes).toBe(1);
    expect(git(['ls-remote', '--heads', 'push-test', `refs/heads/${branch}`])).toContain(commit);
    expect(f.session.database.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'succeeded' });
    await autoPushVerifiedCommit({ ...input, driver: { ...driver, pushCommit: async () => { throw new Error('must not repeat push'); } } });
    await expect(autoPushVerifiedCommit({ ...input, commit: '0'.repeat(40) })).rejects.toThrow();
    await autoPushVerifiedCommit({ ...input, operationId: 'disabled', policy: { auto_push: false }, driver: {
      ...driver, async remoteIdentity() { throw new Error('disabled push must not access remote'); },
    } });
    git(['remote', 'set-url', 'push-test', join(f.box.root, 'changed.git')]);
    await expect(autoPushVerifiedCommit(input)).rejects.toThrow();
  } finally { f.close(); }
}, 60000);

it('retries transient reads before pushing and persists one delivery', async () => {
  const f = await openBindingFixture();
  try {
    let reads = 0, pushes = 0;
    const commit = 'a'.repeat(40);
    await autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'transient-read', boundary: 'task', branch: 'test', commit, policy: { auto_push: true },
      assertCurrent() {}, driver: { remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => {
        if (++reads === 1) throw new GitCommitProcessError('connection_failed', true, 128);
        return pushes ? commit : null;
      }, pushCommit: async () => { pushes++; } } as any });
    expect(reads).toBe(3); expect(pushes).toBe(1);
    expect(f.session.database.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'succeeded' });
  } finally { f.close(); }
});

it('rechecks the remote before retrying a stopped transient push', async () => {
  const f = await openBindingFixture();
  try {
    let reads = 0, pushes = 0;
    const commit = 'a'.repeat(40);
    await autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'transient-write', boundary: 'task', branch: 'test', commit, policy: { auto_push: true },
      assertCurrent() {}, driver: { remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => {
        reads++; return pushes >= 2 ? commit : null;
      }, pushCommit: async () => {
        pushes++; if (pushes === 1) throw new GitCommitProcessError('connection_failed', true, 128);
      } } as any });
    expect(pushes).toBe(2); expect(reads).toBe(4);
  } finally { f.close(); }
});

it('bounds transient retries and preserves unknown delivery when exhausted', async () => {
  const f = await openBindingFixture();
  try {
    let reads = 0;
    await expect(autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'exhausted', boundary: 'task', branch: 'test', commit: 'a'.repeat(40), policy: { auto_push: true },
      assertCurrent() {}, driver: { remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => {
        reads++; throw new GitCommitProcessError('dns_failed', true, 128);
      }, pushCommit: async () => { throw new Error('must not push without remote observation'); } } as any }))
      .rejects.toMatchObject({ details: { causeReason: 'dns_failed', retryAttempts: 5 } });
    expect(reads).toBe(6);
    expect(f.session.database.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'unknown' });
  } finally { f.close(); }
});

it.each(['authentication_failed', 'remote_rejected', 'git_failed', 'stop_unconfirmed'])(
  'does not retry %s', async reason => {
    const f = await openBindingFixture();
    try {
      let reads = 0;
      await expect(autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
        operationId: reason, boundary: 'task', branch: 'test', commit: 'a'.repeat(40), policy: { auto_push: true },
        assertCurrent() {}, driver: { remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => {
          reads++; throw new GitCommitProcessError(reason, reason !== 'stop_unconfirmed', 128);
        }, pushCommit: async () => {} } as any })).rejects.toMatchObject({ details: { causeReason: reason } });
      expect(reads).toBe(1);
    } finally { f.close(); }
  });

it('rechecks authority after backoff before retry I/O', async () => {
  const f = await openBindingFixture();
  try {
    let revoked = false, reads = 0;
    await expect(autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'retry-revoked', boundary: 'task', branch: 'test', commit: 'a'.repeat(40), policy: { auto_push: true },
      assertCurrent() { if (revoked) throw new Error('revoked'); },
      driver: { remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => {
        reads++; revoked = true; throw new GitCommitProcessError('connection_failed', true, 128);
      }, pushCommit: async () => {} } as any })).rejects.toThrow();
    expect(reads).toBe(1);
  } finally { f.close(); }
});

it('retains safe cause and phase when remote confirmation fails; never retries an unclassified push', async () => {
  const f = await openBindingFixture();
  try {
    let reads = 0, pushes = 0;
    const input = { session: f.session, projectId: f.projectId, runId: f.runId, operationId: 'unconfirmed',
      boundary: 'task' as const, branch: 'test', commit: 'a'.repeat(40), policy: { auto_push: true }, assertCurrent() {},
      driver: { remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => {
        reads++; if (reads === 1) return null;
        throw new GitCommitProcessError('timeout', true, null);
      }, pushCommit: async () => { pushes++; throw new GitCommitProcessError('git_failed', true, 128); } } as any };
    await expect(autoPushVerifiedCommit(input)).rejects.toMatchObject({ details: {
      reason: 'auto_push_failed_or_unknown', stage: 'push', causeReason: 'git_failed', exitCode: 128, stopConfirmed: true,
    } });
    expect(pushes).toBe(1);
    expect(reads).toBe(2);
    expect(f.session.database.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'unknown' });
    let reconciledReads = 0;
    await autoPushVerifiedCommit({ ...input, driver: { ...input.driver,
      remoteHead: async () => { reconciledReads++; return input.commit; },
      pushCommit: async () => { throw new Error('must not repeat push'); },
    } });
    expect(reconciledReads).toBe(1);
    expect(f.session.database.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'succeeded' });
  } finally { f.close(); }
});

it('does not start reconciliation I/O when the Git process stop is unconfirmed', async () => {
  const f = await openBindingFixture();
  try {
    let reads = 0;
    await expect(autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'uncertain-stop', boundary: 'task', branch: 'test', commit: 'a'.repeat(40),
      policy: { auto_push: true }, assertCurrent() {}, driver: {
        remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => { reads++; return null; },
        pushCommit: async () => { throw new GitCommitProcessError('stop_unconfirmed', false); },
      } as any })).rejects.toMatchObject({ details: { reason: 'auto_push_failed_or_unknown',
        causeReason: 'stop_unconfirmed', stopConfirmed: false } });
    expect(reads).toBe(1);
  } finally { f.close(); }
});

it('reconciles a transient post-push read failure without repeating an acknowledged write', async () => {
  const f = await openBindingFixture();
  try {
    for (const matches of [true, false]) {
      let reads = 0, pushes = 0;
      const commit = 'a'.repeat(40);
      const input = { session: f.session, projectId: f.projectId, runId: f.runId,
        operationId: `post-read-${matches}`, boundary: 'task' as const, branch: 'test', commit,
        policy: { auto_push: true }, assertCurrent() {}, driver: {
          remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => {
            reads++; if (reads === 1) return null;
            if (reads === 2) throw new GitCommitProcessError('timed_out', true);
            if (reads > 3) throw new Error('unexpected additional remote read');
            return matches ? commit : 'b'.repeat(40);
          }, pushCommit: async () => { pushes++; },
        } as any };
      if (matches) await autoPushVerifiedCommit(input);
      else await expect(autoPushVerifiedCommit(input)).rejects.toMatchObject({ details: {
        reason: 'auto_push_failed_or_unknown', stage: 'remote_after', causeReason: 'timed_out',
      } });
      expect(pushes).toBe(1);
      expect(reads).toBe(3);
      expect(f.session.database.prepare('SELECT status FROM git_pushes WHERE operation_id=?').get(`${input.operationId}:push`))
        .toEqual({ status: matches ? 'succeeded' : 'unknown' });
    }
  } finally { f.close(); }
});

it('does not acknowledge or reconcile through revoked authorization', async () => {
  const f = await openBindingFixture();
  try {
    let revoked = false, reads = 0;
    await expect(autoPushVerifiedCommit({ session: f.session, projectId: f.projectId, runId: f.runId,
      operationId: 'revoked', boundary: 'task', branch: 'test', commit: 'a'.repeat(40), policy: { auto_push: true },
      assertCurrent() { if (revoked) throw new Error('private authority text'); }, driver: {
        remoteIdentity: async () => 'a'.repeat(64), remoteHead: async () => { reads++; return null; },
        pushCommit: async () => { revoked = true; throw new GitCommitProcessError('timeout', true); },
      } as any })).rejects.toMatchObject({ details: { reason: 'auto_push_failed_or_unknown' } });
    expect(reads).toBe(1);
    expect(f.session.database.prepare('SELECT status FROM git_pushes').get()).toEqual({ status: 'unknown' });
  } finally { f.close(); }
});
