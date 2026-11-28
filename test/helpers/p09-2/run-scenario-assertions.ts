import assert from 'node:assert/strict';
import { projectRunObservation } from '../../../packages/core/src/application/run-observation.ts';
import type { RunObservationEvent } from '../../../packages/core/src/ports/run-observation.ts';
import type { BusinessSnapshot, LoggingFixture } from '../p09-1/logging-fixture.ts';
import { runScenarioTaskIds, validateRunScenario } from './run-scenario-config.ts';
import type { RunScenarioId } from './scenario-evidence.ts';

export interface ScenarioFacts {
  scenario: RunScenarioId; commit: string; projectId: string; featureId: string; runId: string | null;
  snapshot: BusinessSnapshot; durable: ReturnType<LoggingFixture['runFacts']>;
  git: { head: string; baseHead: string; status: string; remoteRef: string | null; commits: string[] };
  nodes: readonly RunObservationEvent[];
  deliveries: readonly { deliveryId: string; attempt: number }[];
  preflight: readonly { event?: string; projectId?: string; featureId?: string; runId?: string; status?: string }[];
}

function requireNode(f: ScenarioFacts, node: string, fields: Record<string, unknown> = {}) {
  const found = f.nodes.find(n => n.node === node && n.runId === f.runId
    && Object.entries(fields).every(([key, value]) => (n as unknown as Record<string, unknown>)[key] === value));
  assert.ok(found, `missing ${node} ${JSON.stringify(fields)}`);
  return found;
}

/** Actual SQLite/Git/Host facts are collected independently; no node proves a later operation. */
export function assertScenarioFacts(f: ScenarioFacts, expectedCommit: string, scenario: RunScenarioId) {
  assert.match(expectedCommit, /^[a-f0-9]{40}$/);
  assert.equal(f.commit, expectedCommit); assert.equal(f.scenario, scenario);
  const config = validateRunScenario(scenario);
  assert.ok(f.projectId && f.featureId);
  const run = f.snapshot.runs.find(row => row.id === f.runId);
  if (scenario === 'preflight-rejected') {
    assert.equal(f.runId, null); assert.equal(f.snapshot.runs.length, 0); assert.equal(f.snapshot.attempts.length, 0);
    assert.equal(f.snapshot.sessions.length, 0); assert.equal(f.snapshot.gitOperations.length, 0);
    assert.equal(f.durable.results.length, 0); assert.equal(f.deliveries.length, 0); assert.equal(f.nodes.length, 0);
    assert.ok(f.preflight.some(row => row.event === 'execution.progress.execution_preflight_completed'
      && row.projectId === f.projectId && row.featureId === f.featureId && row.status === 'failed' && !row.runId));
    assert.equal(f.git.remoteRef, null); assert.equal(f.git.head, f.git.baseHead);
    return;
  }
  assert.ok(run, 'missing Run'); assert.equal(run.feature_id, f.featureId);
  assert.ok(f.nodes.length > 0, 'missing normal-level nodes');
  assert.ok(f.nodes.every(n => projectRunObservation(n).ok && n.runId === f.runId && n.projectId === f.projectId && n.featureId === f.featureId));
  for (const node of f.nodes) {
    if (node.source.kind === 'state_event') {
      assert.ok(f.durable.events.some(row => node.source.kind === 'state_event' && row.id === node.source.eventId && row.sequence === node.source.sequence), 'missing persisted source event');
    }
  }
  requireNode(f, 'run.started', { status: 'running' });
  const ownAttempts = f.snapshot.attempts.filter(row => row.run_id === f.runId);
  assert.ok(ownAttempts.length > 0);
  for (const attempt of ownAttempts) {
    const session = f.durable.sessions.find(row => row.id === attempt.session_id && row.attempt_id === attempt.id);
    assert.ok(session, 'missing exact Session association');
    assert.equal(session.status, 'stopped'); assert.ok(Number(session.recording_watermark) > 0);
    const fields = { taskId: attempt.task_id, attemptId: attempt.id };
    requireNode(f, 'task.claimed', { ...fields, status: 'succeeded' });
    const started = requireNode(f, 'session.started', { ...fields, sessionId: session.id, status: 'running' });
    const finished = requireNode(f, 'session.finished', { ...fields, sessionId: session.id, status: 'succeeded' });
    assert.ok(Date.parse(started.occurredAt) <= Date.parse(finished.occurredAt));
    const batches = f.durable.verification.filter(v => v.run_id === f.runId && v.attempt_id === attempt.id && v.task_id === attempt.task_id);
    assert.ok(batches.length > 0, 'missing verification batch');
    assert.ok(batches.some(batch => f.nodes.some(n => n.node === 'verification.started' && n.attemptId === attempt.id
      && n.source.kind === 'verification_batch' && n.source.operationId === batch.id)));
    assert.ok(batches.some(batch => f.nodes.some(n => n.node === 'verification.finished' && n.attemptId === attempt.id
      && n.source.kind === 'verification_batch' && n.source.operationId === batch.id
      && (n.status === 'waiting_manual' ? batch.status === 'passed' : n.status === 'succeeded' ? batch.status === 'passed' : n.status === batch.status))));
  }
  // Every claimed successful Git/notification/closeout node must have independent durable evidence.
  for (const node of f.nodes.filter(n => n.status === 'succeeded')) {
    if (node.node === 'git.commit.completed') {
      assert.equal(node.source.kind, 'git_operation');
      const op = f.snapshot.gitOperations.find(row => row.id === ('operationId' in node.source ? node.source.operationId : null));
      assert.ok(op && ['succeeded', 'no_change'].includes(String(op.status)) && op.run_id === f.runId && op.attempt_id === node.attemptId);
      assert.equal(node.commitSha, op.actual_commit);
      assert.ok(f.git.commits.includes(String(op.actual_commit)), 'commit must exist in real Git history');
    }
    if (node.node === 'git.push.completed') {
      assert.ok(config.push, 'disabled push cannot produce success');
      assert.ok(f.durable.pushes.some(row => row.run_id === f.runId && row.status === 'succeeded' && row.commit_sha === node.commitSha
        && node.source.kind === 'git_operation' && node.source.operationId.startsWith(String(row.operation_id) + ':')));
      assert.ok(f.git.commits.includes(String(node.commitSha)));
    }
    if (node.node === 'notification.delivered') {
      assert.equal(node.source.kind, 'notification_delivery');
      const id = 'operationId' in node.source ? node.source.operationId : null;
      const delivery = f.durable.notifications.find(row => row.id === id);
      const result = f.durable.results.find(row => row.delivery_id === id && row.outcome === 'succeeded' && row.receipt !== null);
      assert.ok(delivery && delivery.status === 'delivered' && delivery.last_receipt !== null && result);
      assert.ok(node.source.kind === 'notification_delivery' && node.source.eventId === delivery.event_id && delivery.project_id === f.projectId);
      assert.ok(f.durable.events.some(row => row.id === delivery.event_id), 'missing notification source event');
      assert.ok(f.deliveries.some(sent => sent.deliveryId === id && sent.attempt === result.attempt), 'missing actual channel receipt');
    }
    if (node.node === 'feature.closeout.completed') {
      assert.ok(node.source.kind === 'feature_closeout' && node.source.operationId === f.runId);
      assert.ok(f.durable.closeouts.some(row => row.run_id === f.runId && row.feature_id === f.featureId && row.status === 'completed'));
    }
  }
  if (scenario === 'verification-failed' || scenario === 'manual-gate') {
    assert.notEqual(run.status, 'succeeded');
    assert.ok(!f.nodes.some(n => n.node === 'run.finished' && n.status === 'succeeded'));
    if (scenario === 'manual-gate') { assert.equal(run.status, 'paused'); assert.equal(run.reason, 'approval'); }
    assert.equal(ownAttempts.filter(row => row.task_id === runScenarioTaskIds[1]).length, 0, 'successor was released');
    assert.ok(f.snapshot.tasks.some(row => row.id === runScenarioTaskIds[0] && row.status !== 'passed'));
    const status = scenario === 'manual-gate' ? 'waiting_manual' : 'failed';
    requireNode(f, 'verification.finished', { taskId: runScenarioTaskIds[0], status });
    if (scenario === 'manual-gate') assert.ok(f.snapshot.tasks.some(row => row.id === runScenarioTaskIds[0] && row.manual_block === 1));
    else {
      assert.ok(f.durable.verification.some(row => row.run_id === f.runId && row.status === 'failed'));
      assert.equal(f.snapshot.gitOperations.filter(row => row.run_id === f.runId && ['succeeded', 'no_change'].includes(String(row.status))).length, 0);
      assert.ok(!f.nodes.some(n => n.node.startsWith('git.') && n.status === 'succeeded'));
    }
    assert.ok(!f.nodes.some(n => n.node === 'feature.closeout.completed' && n.status === 'succeeded'));
    if (scenario === 'manual-gate') {
      assert.equal(f.snapshot.gitOperations.filter(row => row.run_id === f.runId && ['succeeded', 'no_change'].includes(String(row.status))).length, 0);
      assert.ok(!f.nodes.some(n => n.node.startsWith('git.') && n.status === 'succeeded'));
    }
    assert.equal(f.git.remoteRef, null);
    return;
  }
  assert.equal(run.status, 'succeeded'); assert.equal(ownAttempts.length, 2);
  const commits = f.snapshot.gitOperations.filter(row => row.run_id === f.runId && row.operation_type === 'task_commit');
  assert.equal(commits.length, 2);
  for (const id of runScenarioTaskIds) {
    const task = f.snapshot.tasks.find(row => row.id === id);
    assert.equal(task?.status, 'passed');
    const attempt = ownAttempts.find(row => row.task_id === id); assert.ok(attempt); assert.equal(attempt.status, 'succeeded');
    const op = commits.find(row => row.actual_commit && f.nodes.some(n => n.node === 'git.commit.completed'
      && n.taskId === id && n.attemptId === attempt.id && n.source.kind === 'git_operation' && n.source.operationId === row.id));
    assert.ok(op, 'missing exact task commit');
    assert.equal(op.status, config.noChange ? 'no_change' : 'succeeded');
    requireNode(f, 'verification.finished', { taskId: id, attemptId: attempt.id, status: 'succeeded' });
  }
  const firstCommit = requireNode(f, 'git.commit.completed', { taskId: runScenarioTaskIds[0], status: 'succeeded' });
  const secondClaim = requireNode(f, 'task.claimed', { taskId: runScenarioTaskIds[1], status: 'succeeded' });
  assert.ok(Date.parse(firstCommit.occurredAt) <= Date.parse(secondClaim.occurredAt), 'dependency commit must precede successor claim');
  requireNode(f, 'feature.closeout.completed', { status: 'succeeded' });
  requireNode(f, 'notification.delivered', { status: 'succeeded' });
  requireNode(f, 'run.finished', { status: 'succeeded' });
  assert.equal(f.git.status, '');
  if (config.noChange) assert.equal(f.git.head, f.git.baseHead);
  else assert.notEqual(f.git.head, f.git.baseHead);
  if (config.push) { requireNode(f, 'git.push.completed', { status: 'succeeded' }); assert.equal(f.git.remoteRef, f.git.head); }
  else { assert.equal(f.git.remoteRef, null); assert.equal(f.durable.pushes.length, 0); }
  assert.equal(f.snapshot.leases.length, 0);
  assert.equal(f.snapshot.slots.filter(row => ['held', 'quarantined'].includes(String(row.state))).length, 0);
}
