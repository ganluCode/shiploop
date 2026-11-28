import assert from 'node:assert/strict';

/** Test-only subset of facts; collection and scenario execution remain separate. */
export interface EvidenceNode {
  node: string; status: string; runId?: string; taskId?: string; attemptId?: string; sessionId?: string;
  verificationBatchId?: string; gitOperationId?: string; commitSha?: string;
  source?: { kind: string; operationId: string };
}
export interface RunEvidence {
  scenario: string; commit: string; runId: string; taskId: string; attemptId: string; sessionId: string;
  verificationBatchId: string; gitOperationId: string; pushSourceId: string; actualCommit: string; head: string; remoteRef: string | null;
  worktreeStatus: string; deliveryId: string; notificationReceipt: boolean; nodes: EvidenceNode[];
}

/** Checks a single pushed Task's correlated evidence. It does not execute a scenario. */
export function assertRunEvidence(f: RunEvidence, testedCommit: string, scenario: 'push-enabled'): void {
  assert.match(testedCommit, /^[a-f0-9]{40}$/);
  assert.equal(f.commit, testedCommit);
  assert.equal(f.scenario, scenario);
  for (const id of [f.runId, f.taskId, f.attemptId, f.sessionId, f.verificationBatchId, f.gitOperationId, f.pushSourceId, f.deliveryId]) assert.ok(id);
  assert.match(f.actualCommit, /^[a-f0-9]{40}$/);
  assert.equal(f.head, f.actualCommit);
  assert.equal(f.worktreeStatus, '');
  assert.equal(f.remoteRef, f.actualCommit);
  assert.equal(f.notificationReceipt, true);
  const has = (node: string, status: string, fields: Partial<EvidenceNode>) => {
    assert.ok(f.nodes.some(value => value.node === node && value.status === status && value.runId === f.runId
      && Object.entries(fields).every(([key, expected]) => value[key as keyof EvidenceNode] === expected)), `missing ${node}`);
  };
  has('run.started', 'running', {});
  has('task.claimed', 'succeeded', { taskId: f.taskId, attemptId: f.attemptId });
  has('session.started', 'running', { taskId: f.taskId, attemptId: f.attemptId, sessionId: f.sessionId });
  has('session.finished', 'succeeded', { taskId: f.taskId, attemptId: f.attemptId, sessionId: f.sessionId });
  const operation = (node: string, status: string, kind: string, id: string, fields: Partial<EvidenceNode>) => {
    assert.ok(f.nodes.some(value => value.node === node && value.status === status && value.runId === f.runId
      && value.source?.kind === kind && value.source.operationId === id
      && Object.entries(fields).every(([key, expected]) => value[key as keyof EvidenceNode] === expected)), `missing ${node}`);
  };
  operation('verification.started', 'running', 'verification_batch', f.verificationBatchId, { taskId: f.taskId, attemptId: f.attemptId });
  operation('verification.finished', 'succeeded', 'verification_batch', f.verificationBatchId, { taskId: f.taskId, attemptId: f.attemptId });
  operation('git.commit.completed', 'succeeded', 'git_operation', f.gitOperationId, { taskId: f.taskId, attemptId: f.attemptId, commitSha: f.actualCommit });
  operation('git.push.completed', 'succeeded', 'git_operation', f.pushSourceId, { commitSha: f.actualCommit });
  has('feature.closeout.completed', 'succeeded', {});
  assert.ok(f.nodes.some(value => value.node === 'notification.delivered' && value.status === 'succeeded'
    && value.runId === f.runId && value.source?.kind === 'notification_delivery' && value.source.operationId === f.deliveryId));
}
