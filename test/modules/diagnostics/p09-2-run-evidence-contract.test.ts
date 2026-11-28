import { expect, it } from 'vitest';
import { assertRunEvidence, type RunEvidence } from '../../helpers/p09-2/run-evidence.ts';

const sha = 'a'.repeat(40);
function evidence(): RunEvidence {
  return { scenario: 'push-enabled', commit: sha, runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session',
    verificationBatchId: 'verification', gitOperationId: 'git', pushSourceId: 'git:push:attempt', actualCommit: sha, head: sha, remoteRef: sha,
    worktreeStatus: '', deliveryId: 'delivery', notificationReceipt: true,
    nodes: [
      { node: 'run.started', status: 'running', runId: 'run' },
      { node: 'task.claimed', status: 'succeeded', runId: 'run', taskId: 'task', attemptId: 'attempt' },
      { node: 'session.started', status: 'running', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session' },
      { node: 'session.finished', status: 'succeeded', runId: 'run', taskId: 'task', attemptId: 'attempt', sessionId: 'session' },
      { node: 'verification.started', status: 'running', runId: 'run', taskId: 'task', attemptId: 'attempt', source: { kind: 'verification_batch', operationId: 'verification' } },
      { node: 'verification.finished', status: 'succeeded', runId: 'run', taskId: 'task', attemptId: 'attempt', source: { kind: 'verification_batch', operationId: 'verification' } },
      { node: 'git.commit.completed', status: 'succeeded', runId: 'run', taskId: 'task', attemptId: 'attempt', source: { kind: 'git_operation', operationId: 'git' }, commitSha: sha },
      { node: 'git.push.completed', status: 'succeeded', runId: 'run', source: { kind: 'git_operation', operationId: 'git:push:attempt' }, commitSha: sha },
      { node: 'feature.closeout.completed', status: 'succeeded', runId: 'run' },
      { node: 'notification.delivered', status: 'succeeded', runId: 'run', source: { kind: 'notification_delivery', operationId: 'delivery' } },
    ] };
}

it('requires independently correlated run, session, verification, Git and notification facts', () => {
  expect(() => assertRunEvidence(evidence(), sha, 'push-enabled')).not.toThrow();
  for (const field of ['runId', 'attemptId', 'sessionId', 'verificationBatchId', 'gitOperationId', 'pushSourceId', 'deliveryId'] as const) {
    const value = evidence(); value[field] = 'wrong';
    expect(() => assertRunEvidence(value, sha, 'push-enabled'), field).toThrow();
  }
  const missing = evidence(); missing.nodes = missing.nodes.filter(node => node.node !== 'session.finished');
  expect(() => assertRunEvidence(missing, sha, 'push-enabled')).toThrow();
  const noReceipt = evidence(); noReceipt.notificationReceipt = false;
  expect(() => assertRunEvidence(noReceipt, sha, 'push-enabled')).toThrow();
});

it('rejects wrong tested identity and contradictory Git facts', () => {
  expect(() => assertRunEvidence(evidence(), 'b'.repeat(40), 'push-enabled')).toThrow();
  const wrongScenario = evidence(); wrongScenario.scenario = 'push-disabled';
  expect(() => assertRunEvidence(wrongScenario, sha, 'push-enabled')).toThrow();
  for (const field of ['actualCommit', 'head', 'remoteRef'] as const) {
    const value = evidence(); value[field] = 'b'.repeat(40);
    expect(() => assertRunEvidence(value, sha, 'push-enabled'), field).toThrow();
  }
  const dirty = evidence(); dirty.worktreeStatus = ' M file';
  expect(() => assertRunEvidence(dirty, sha, 'push-enabled')).toThrow();
});
