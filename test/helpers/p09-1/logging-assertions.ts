import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { BusinessSnapshot } from './logging-fixture.ts';
import { sentinels } from './scenario-config.ts';
import { MissingLoggingEvidenceError } from './evidence-result.ts';

/** Returns comparable business facts; IDs, timestamps and commit dates intentionally differ between sandboxes. */
export function assertSuccessfulWork(snapshot: BusinessSnapshot, runId: string, taskId: string) {
  const run = snapshot.runs.find(row => row.id === runId);
  if (!run) throw new MissingLoggingEvidenceError('run');
  assert.equal(run.status, 'succeeded', 'authorized Run must actually succeed');
  const task = snapshot.tasks.find(row => row.id === taskId && row.feature_id === run.feature_id);
  assert.equal(task?.status, 'passed', 'Runtime completion cannot replace Task verification');
  const attempts = snapshot.attempts.filter(row => row.run_id === runId && row.task_id === taskId);
  assert.equal(attempts.length, 1, 'exactly one authorized Attempt');
  assert.equal(attempts[0].status, 'succeeded');
  const session = snapshot.sessions.find(row => row.id === attempts[0].session_id);
  assert.equal(session?.status, 'stopped');
  assert.ok(Number(session.recording_watermark) > 0, 'real Recorder watermark');
  const usage = JSON.parse(String(attempts[0].usage_summary));
  assert.equal(usage.inputTokens, 11);
  assert.equal(usage.outputTokens, 3);
  assert.equal(usage.costMicros ?? null, null);
  const commits = snapshot.gitOperations.filter(row => row.run_id === runId && row.operation_type === 'task_commit');
  if (commits.length === 0) throw new MissingLoggingEvidenceError('task_commit');
  assert.equal(commits.length, 1, 'controlled Task commit must exist');
  assert.equal(commits[0].status, 'succeeded');
  assert.match(String(commits[0].actual_commit), /^[a-f0-9]{40}$/);
  assert.notEqual(commits[0].actual_commit, commits[0].expected_head);
  const workspace = snapshot.repositories.find(row => row.path === run.feature_id);
  if (!workspace || workspace.resultDigest === null) throw new MissingLoggingEvidenceError('worktree_side_effect');
  assert.equal(workspace.status, '', 'verified worktree must be clean');
  assert.ok(workspace.commits >= 1);
  assert.equal(workspace.resultDigest, createHash('sha256').update(sentinels.code + '\n').digest('hex'));
  assert.equal(snapshot.leases.length, 0, 'no remaining workspace lease');
  assert.equal(snapshot.slots.filter(row => row.state === 'held' || row.state === 'quarantined').length, 0);
  return { task: task.status, run: run.status, attempt: attempts[0].status, session: session.status,
    tree: workspace.tree, worktree: workspace.status, resultDigest: workspace.resultDigest,
    taskCommits: commits.length, leases: snapshot.leases.length, usage: { input: usage.inputTokens, output: usage.outputTokens, source: 'synthetic' } };
}

export function assertRecorderBlocked(snapshot: BusinessSnapshot, runId: string, taskId: string) {
  const attempts = snapshot.attempts.filter(row => row.run_id === runId);
  assert.equal(attempts.length, 1);
  assert.notEqual(attempts[0].status, 'succeeded', 'required Recorder failure cannot succeed');
  assert.ok(snapshot.tasks.some(row => row.id === taskId && row.status !== 'passed'));
  assert.notEqual(snapshot.runs.find(row => row.id === runId)?.status, 'succeeded');
  assert.equal(snapshot.gitOperations.filter(row => row.run_id === runId && row.status === 'succeeded').length, 0);
  assert.equal(snapshot.leases.length, 0, 'confirmed stopped Recorder failure releases occupancy');
  const worktrees = snapshot.repositories.filter(row => row.path !== 'source');
  assert.ok(worktrees.length > 0, 'failed worktree is retained');
  assert.ok(worktrees.every(row => row.commits === 0));
}

export function assertSameBusiness(baseline: ReturnType<typeof assertSuccessfulWork>, fault: ReturnType<typeof assertSuccessfulWork>) {
  assert.deepEqual(fault, baseline, 'auxiliary logging fault changed business result, Git tree, usage or occupancy');
}
