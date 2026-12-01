import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCEPTANCE_CHECKS, ACCEPTANCE_RUN_SCENARIOS, acceptanceCoverage } from '../../../helpers/harness-integration/acceptance-plan.ts';
import { pushVerifiedCommit } from '../../../../packages/core/src/application/auto-push.ts';
import { GitCommitProcessError } from '../../../../packages/core/src/ports/controlled-git-commit.ts';
import type { AutoPushInput, AutoPushRecord, GitPushObservationReceipt } from '../../../../packages/core/src/ports/auto-push.ts';

function pushFixture(autoPush = true) {
  const sha = 'a'.repeat(40);
  let record: AutoPushRecord | undefined;
  let remote: string | null = null;
  const calls: string[] = [], receipts: GitPushObservationReceipt[] = [];
  const deps = {
    store: { read: () => record, register: (value: AutoPushRecord) => { record = { ...value }; },
      settle: (status: 'succeeded' | 'unknown') => { if (!record) throw Error('missing intent'); record.status = status; } },
    observations: { record: (value: GitPushObservationReceipt) => { receipts.push(value); }, unresolved: () => undefined },
  };
  const input: AutoPushInput = { projectId: 'fixture-project', runId: 'fixture-run', operationId: 'fixture-operation',
    boundary: 'task', branch: 'fixture-branch', commit: sha,
    policy: { commitMode: 'task_and_feature', auto_push: autoPush }, assertCurrent: () => {},
    driver: { remoteIdentity: async () => { calls.push('identity'); return 'b'.repeat(64); },
      remoteHead: async () => { calls.push('read'); return remote; },
      pushCommit: async (_name, branch, commit) => { calls.push(`push:${branch}:${commit}`); remote = commit; } },
  };
  return { sha, input, deps, calls, receipts, record: () => record,
    setRemote: (value: string | null) => { remote = value; } };
}

describe('P09-13 F-011 local delivery decisions; full Phase remains separate', () => {
  it('registers executable Host/CLI cases with explicit required evidence', () => {
    expect(ACCEPTANCE_RUN_SCENARIOS).toEqual(['push-enabled', 'push-disabled', 'verification-failed', 'manual-gate']);
    expect(existsSync('test/phase/p09/harness-acceptance-delivery.test.ts')).toBe(true);
    expect(existsSync('test/helpers/p09-1/logging-fixture.ts')).toBe(true);
    expect(new Set(ACCEPTANCE_CHECKS.map(c => c.id)).size).toBe(ACCEPTANCE_CHECKS.length);
    for (const scene of ACCEPTANCE_CHECKS) {
      expect(existsSync(scene.file), scene.file).toBe(true);
      expect(scene.minimum).toBeGreaterThan(0);
      expect(scene.facts.length).toBeGreaterThan(1);
      expect(() => new RegExp(scene.pattern)).not.toThrow();
    }
    const entry = readFileSync('test/phase/p09/harness-acceptance-delivery.test.ts', 'utf8');
    expect(entry).toContain('runRunScenario');
    expect(entry).toContain('runFailureCase');
  });
  it('never counts an absent or partial Phase window as acceptance', () => {
    expect(acceptanceCoverage({})).toMatchObject({ status: 'not_run' });
    expect(acceptanceCoverage({ 'push-enabled': 'passed' })).toMatchObject({ status: 'incomplete' });
    expect(acceptanceCoverage({ foreign: 'passed' })).toMatchObject({ status: 'invalid' });
    const all = Object.fromEntries([...ACCEPTANCE_RUN_SCENARIOS, ...ACCEPTANCE_CHECKS.map(c => c.id)].map(id => [id, 'passed']));
    expect(acceptanceCoverage(all)).toMatchObject({ status: 'collected', phaseAccepted: false });
    expect(acceptanceCoverage({ ...all, 'phase-scope-gates': 'failed' })).toMatchObject({ status: 'failed' });
    expect(acceptanceCoverage({ ...all, 'phase-scope-gates': 'not_run' })).toMatchObject({ status: 'incomplete' });
  });
  it('disabled auto_push performs no Git or receipt writes', async () => {
    const f = pushFixture(false); await pushVerifiedCommit(f.input, f.deps);
    expect(f.calls).toEqual([]); expect(f.record()).toBeUndefined(); expect(f.receipts).toEqual([]);
  });
  it('compares the remote then publishes only the verified branch and SHA', async () => {
    const f = pushFixture(); await pushVerifiedCommit(f.input, f.deps);
    expect(f.calls).toEqual(['identity', 'read', `push:fixture-branch:${f.sha}`, 'read']);
    expect(f.record()).toMatchObject({ status: 'succeeded', commit: f.sha });
    expect(f.receipts.at(-1)).toMatchObject({ commitSha: f.sha, outcome: 'succeeded' });
    const before = [...f.calls]; await pushVerifiedCommit(f.input, f.deps);
    expect(f.calls.slice(before.length)).toEqual(['identity']);
  });
  it('reconciles a lost receipt from the remote SHA without another push', async () => {
    const f = pushFixture();
    f.input.driver.pushCommit = async () => { f.calls.push('push-lost-receipt'); f.setRemote(f.sha); throw new GitCommitProcessError('connection_failed', true, 128); };
    await pushVerifiedCommit(f.input, f.deps);
    expect(f.calls.filter(c => c.startsWith('push'))).toHaveLength(1);
    expect(f.record()?.status).toBe('succeeded');
    expect(f.receipts.at(-1)).toMatchObject({ phase: 'reconciled', outcome: 'succeeded' });
  });
  it('retains publication failure and original commit on remote rejection', async () => {
    const f = pushFixture();
    f.input.driver.pushCommit = async () => { f.calls.push('rejected'); throw new GitCommitProcessError('remote_rejected', true, 1); };
    await expect(pushVerifiedCommit(f.input, f.deps)).rejects.toThrow();
    expect(f.record()).toMatchObject({ status: 'unknown', commit: f.sha });
    expect(f.calls.filter(c => c === 'rejected')).toHaveLength(1);
    expect(f.receipts.at(-1)).toMatchObject({ outcome: 'failed' });
  });
  it('rechecks the remote before retrying a transient connection failure', async () => {
    const f = pushFixture(); let attempts = 0;
    f.input.driver.waitForRetry = async () => { f.calls.push('wait'); };
    f.input.driver.pushCommit = async (_remote, _branch, commit) => {
      f.calls.push('push');
      if (++attempts === 1) throw new GitCommitProcessError('connection_failed', true, 128);
      f.setRemote(commit);
    };
    await pushVerifiedCommit(f.input, f.deps);
    expect(f.calls).toEqual(['identity', 'read', 'push', 'read', 'wait', 'read', 'push', 'read']);
    expect(f.record()).toMatchObject({ status: 'succeeded', commit: f.sha });
    expect(f.receipts.some(receipt => receipt.errorCode === 'connection_failed')).toBe(true);
  });
  it('refuses a changed verified SHA on replay before another remote write', async () => {
    const f = pushFixture(); await pushVerifiedCommit(f.input, f.deps); const count = f.calls.length;
    await expect(pushVerifiedCommit({ ...f.input, commit: 'c'.repeat(40) }, f.deps)).rejects.toThrow();
    expect(f.calls.slice(count)).toEqual(['identity']);
    expect(f.record()?.commit).toBe(f.sha);
  });
});
