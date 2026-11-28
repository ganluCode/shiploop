import { expect, it } from 'vitest';
import { pushVerifiedCommit } from '../../../packages/core/src/application/auto-push.ts';
import { projectGitPushReceipt } from '../../../packages/core/src/application/git-push-observation.ts';
import { runWithDebug } from '../../../packages/core/src/application/execution-debug.ts';
import { GitCommitProcessError } from '../../../packages/core/src/ports/controlled-git-commit.ts';
import type { AutoPushInput, AutoPushRecord, GitPushObservationReceipt } from '../../../packages/core/src/ports/auto-push.ts';

function fixture() {
  let state: AutoPushRecord | undefined, at = 1000, remote: string | null = null;
  let pushes = 0, reads = 0, failReceipt = false, failObserver = false;
  const receipts: GitPushObservationReceipt[] = [];
  const commit = 'a'.repeat(40);
  const input: AutoPushInput = { projectId: 'p', runId: 'r', operationId: 'op', boundary: 'task', branch: 'feat/test', commit,
    taskContext: { batchId: 'b', attemptId: 'a', taskId: 't' }, policy: { auto_push: true }, assertCurrent() {}, driver: {
      remoteIdentity: async () => 'd'.repeat(64), remoteHead: async () => { reads++; return remote; },
      pushCommit: async () => { pushes++; at += 23; remote = commit; }, waitForRetry: async () => {},
    } as AutoPushInput['driver'] };
  const deps = { nowMs: () => at, store: {
    read: () => state, register: (v: AutoPushRecord) => { state = { ...v }; },
    settle: (status: 'succeeded' | 'unknown') => { if (status === 'succeeded' && failReceipt) throw Error('receipt lost'); state!.status = status; },
  }, observations: {
    record: (v: GitPushObservationReceipt) => { if (failObserver) throw Error('sink'); receipts.push(structuredClone(v)); },
    unresolved: () => receipts.findLast(v => v.outcome === 'reconcile_required'),
  } };
  return { input, deps, receipts, run: () => pushVerifiedCommit(input, deps), counts: () => ({ pushes, reads }), state: () => state,
    remote: (v: string | null) => { remote = v; }, failReceipt: () => { failReceipt = !failReceipt; },
    failObserver: () => { failObserver = true; }, advance: () => { at += 100_000; } };
}

it('[case:push-boundaries] records each actual push boundary and replays the acknowledged operation without new writes', async () => {
  const f = fixture();
  await f.run();
  expect(f.receipts.map(v => v.phase)).toEqual(['started', 'finished']);
  const done = projectGitPushReceipt(f.receipts[1]!, 'root')!;
  expect(done).toMatchObject({ node: 'git.push.completed', status: 'succeeded', commitSha: f.input.commit,
    durationMs: 23, attemptId: 'a', runId: 'r', deliveryOutcome: 'succeeded' });
  expect(projectGitPushReceipt(f.receipts[1]!, 'root')!.eventId).toBe(done.eventId);
  await f.run();
  expect(f.counts().pushes).toBe(1);
  expect(f.receipts).toHaveLength(2);
});

it('[case:push-disabled] disabled or revoked push has no successful observation or I/O', async () => {
  const f = fixture(); f.input.policy = { auto_push: false };
  await f.run(); expect(f.counts()).toEqual({ pushes: 0, reads: 0 }); expect(f.receipts).toEqual([]);
  f.input.policy = { auto_push: true }; f.input.assertCurrent = () => { throw Error('revoked'); };
  await expect(f.run()).rejects.toThrow('revoked'); expect(f.receipts).toEqual([]); expect(f.counts().pushes).toBe(0);
});

it('[case:remote-no-change] a matching remote without a push is explicit no_change with unknown duration', async () => {
  const f = fixture(); f.remote(f.input.commit); await f.run();
  expect(f.counts().pushes).toBe(0);
  const done = projectGitPushReceipt(f.receipts[0]!, 'root')!;
  expect(done.deliveryOutcome).toBe('no_change'); expect(done).not.toHaveProperty('durationMs');
});

it('[case:push-rejected] preserves failed command and separate unconfirmed delivery, without leaking arbitrary Git errors', async () => {
  const f = fixture(); f.input.driver.pushCommit = async () => { throw new GitCommitProcessError('remote_rejected', true, 128); };
  await expect(f.run()).rejects.toMatchObject({ details: { causeReason: 'remote_rejected' } });
  expect(f.state()?.status).toBe('unknown');
  expect(projectGitPushReceipt(f.receipts.at(-1)!, 'root')).toMatchObject({ status: 'failed', deliveryOutcome: 'failed', errorCode: 'remote_rejected' });
  const g = fixture(); g.input.driver.pushCommit = async () => { throw Error('https://secret@example.invalid PRIVATE_DIFF'); };
  await expect(g.run()).rejects.toThrow();
  expect(JSON.stringify(g.receipts)).not.toMatch(/secret|PRIVATE_DIFF/);
  expect(g.receipts.at(-1)?.outcome).toBe('reconcile_required');
  expect(projectGitPushReceipt(g.receipts.at(-1)!, 'root')).not.toHaveProperty('durationMs');
});

it('[case:lost-push-receipt] receipt loss remains unconfirmed until read-only recovery confirms and persists the remote', async () => {
  const f = fixture(); f.failReceipt();
  await expect(f.run()).rejects.toThrow();
  expect(f.counts().pushes).toBe(1);
  expect(f.receipts.at(-1)?.outcome).toBe('reconcile_required');
  const attemptId = f.receipts.at(-1)!.pushAttemptId;
  f.failReceipt(); f.advance(); await f.run();
  expect(f.counts().pushes).toBe(1);
  expect(f.receipts.at(-1)).toMatchObject({ phase: 'reconciled', outcome: 'succeeded', pushAttemptId: attemptId });
  expect(projectGitPushReceipt(f.receipts.at(-1)!, 'root')).not.toHaveProperty('durationMs');
});

it('[case:distinct-push-retries] transient retries keep distinct actual attempt IDs and respect existing retry policy', async () => {
  const f = fixture(); let calls = 0;
  const original = f.input.driver.pushCommit!;
  f.input.driver.pushCommit = async (...args) => {
    if (++calls === 1) throw new GitCommitProcessError('connection_failed', true, 128);
    return original(...args);
  };
  await f.run();
  const starts = f.receipts.filter(v => v.phase === 'started');
  expect(starts).toHaveLength(2); expect(starts[0]!.pushAttemptId).not.toBe(starts[1]!.pushAttemptId);
  expect(f.receipts.at(-1)?.outcome).toBe('succeeded');
});

it('[case:push-error-redaction] a Git exception message cannot enter debug or node summaries', async () => {
  const f = fixture(), records: unknown[] = [];
  f.input.driver.remoteHead = async () => { throw Error('private_git_error_body'); };
  await expect(runWithDebug({ enabled: () => true, emit: (_scope, record) => { records.push(record); } },
    { projectId: 'p', runId: 'r' }, () => f.run())).rejects.toThrow();
  const output = JSON.stringify([records, f.receipts]);
  expect(output).not.toContain('private_git_error_body');
  expect(output).toContain('git_push_unconfirmed');
});

it('[case:async-observation-isolation] asynchronous journal rejection is contained without changing the delivery result', async () => {
  const f = fixture(); f.deps.observations.record = () => Promise.reject(Error('async sink'));
  await f.run(); await Promise.resolve(); await f.run();
  expect(f.state()?.status).toBe('succeeded'); expect(f.counts().pushes).toBe(1);
});

it('[case:observation-isolation] synchronous journal failure never repeats or changes a push', async () => {
  const f = fixture(); f.failObserver(); await f.run(); await f.run();
  expect(f.state()?.status).toBe('succeeded'); expect(f.counts().pushes).toBe(1);
});
