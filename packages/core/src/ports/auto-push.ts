import type { GitCommitDriverSession } from './controlled-git-commit.js';
import type { DeliveryPolicySection } from './delivery-policy.js';
import type { RunObservationContext, RunObservationDeliveryOutcome } from './run-observation.js';

export interface AutoPushRecord {
  projectId: string; runId: string; remote: string; remoteDigest: string; branch: string; commit: string; status: string;
}
/** Existing push protocol storage, independent of auxiliary observation receipts. */
export interface AutoPushStore {
  read(): AutoPushRecord | undefined;
  register(record: AutoPushRecord): void;
  settle(status: 'succeeded' | 'unknown'): void;
}
export interface GitPushObservationReceipt {
  schemaVersion: 1;
  operationId: string;
  pushAttemptId: string;
  context: RunObservationContext & { projectId: string; runId: string };
  commitSha: string;
  phase: 'started' | 'finished' | 'reconciled';
  outcome: RunObservationDeliveryOutcome;
  occurredAtUtcMs: number;
  startedAtUtcMs: number | null;
  endedAtUtcMs: number | null;
  errorCode?: string;
}
export function gitPushObservationId(receipt: GitPushObservationReceipt): string {
  return `git-push-observation:${receipt.operationId}:${receipt.pushAttemptId}:${receipt.phase}`;
}
export interface GitPushObservationStore {
  record(receipt: GitPushObservationReceipt): void | Promise<void>;
  /** Only correlation, never authority to launch/repeat a push. */
  unresolved(): GitPushObservationReceipt | undefined;
}
export interface AutoPushInput {
  projectId: string; runId: string; operationId: string;
  boundary: 'task' | 'feature'; branch: string; commit: string;
  taskContext?: { batchId: string; attemptId: string; taskId: string };
  policy: DeliveryPolicySection;
  driver: Pick<GitCommitDriverSession, 'remoteIdentity' | 'remoteHead' | 'pushCommit' | 'remainingBudgetMs' | 'waitForRetry'>;
  assertCurrent(): void;
}
