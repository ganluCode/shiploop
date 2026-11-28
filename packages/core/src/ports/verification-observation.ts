import type { RunObservationContext, RunObservationEvent, RunObservationNextAction } from './run-observation.js';

/** Auxiliary immutable receipt; never used to authorize checks, settle budgets or grant acceptance. */
export interface VerificationObservationReceipt {
  readonly schemaVersion: 1;
  readonly batchId: string;
  readonly batchRevision: number;
  readonly anchorRunId: string;
  readonly context: RunObservationContext & { projectId: string; featureId: string; runId: string; taskId: string; attemptId: string };
  readonly phase: 'started' | 'finished' | 'approval';
  readonly occurredAtUtcMs: number;
  readonly startedAtUtcMs: number | null;
  readonly scope: 'task' | 'feature' | 'unknown';
  readonly status: RunObservationEvent['status'];
  readonly errorCode?: string;
  readonly nextAction?: RunObservationNextAction;
}

export function verificationObservationId(receipt: VerificationObservationReceipt): string {
  return `verification-observation:${receipt.batchId}:${receipt.phase}`;
}
