/** Internal PoC vocabulary. No schema, wire command, actor or persistence authority. */
import type { ExecutionRunStatus, ExecutionStopOperationStatus } from '../execution-store.js';
import type { VerificationBatchStatus } from '../verification-store.js';
import type { MachineVerificationResult } from '../verification-aggregate.js';
import type { CodeAttemptOutcome } from '../code-attempt-budget.js';
import type { PreparedExecutionResume } from '../execution-resume.js';
import type { PreparedFinalizationRetry, FinalizationRetryScope } from '../finalization-retry.js';

export const RUN_STATES = ['queued', 'preflight', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'interrupted', 'failed', 'completed'] as const;
export type RunState = typeof RUN_STATES[number];
export const VERIFICATION_STATES = ['pending', 'running', 'passed', 'failed', 'repair_required', 'manual_approval_required', 'error', 'inconclusive'] as const;
export type VerificationState = typeof VERIFICATION_STATES[number];

/** Events contain intent/identity only. Permission, budget and stop assertions are never payload fields. */
export type RunEvent =
  | { readonly type: 'preflight' }
  | { readonly type: 'dispatch' | 'pause' | 'pause-boundary' | 'resume' | 'stop' | 'stop-observed' | 'complete' | 'fail' | 'recover' }
  | { readonly type: 'retry-final'; readonly historicalRunId: string }
  | { readonly type: 'graceful-shutdown' };
export type VerificationEvent =
  | { readonly type: 'start' | 'retry-verification' }
  | { readonly type: 'finish'; readonly verificationBatchId: string; readonly executionVersion: number }
  | { readonly type: 'continue-passed'; readonly verificationBatchId: string; readonly observationDigest: string };

/** Identity fields are copied from current committed records, never observation logs. */
export interface FactIdentity {
  readonly projectId: string;
  readonly featureId: string;
  readonly batchId: string;
  readonly runId: string;
  readonly runRevision: number;
  readonly attemptId: string | null;
  readonly executionVersion: number | null;
  readonly owner: string | null;
  readonly hostInstanceId: string | null;
  readonly verificationBatchId: string | null;
  readonly verificationRevision: number | null;
  readonly codeDigest: string | null;
  readonly policyDigest: string | null;
  readonly environmentDigest: string | null;
  readonly evidenceRefs: readonly string[];
}

export interface RunProjectionFacts {
  readonly run: { readonly id: string; readonly status: ExecutionRunStatus | string } | null;
  readonly phase: 'persisted' | 'preflight';
  /** null = known absent; undefined = not read. Identity must be checked by the reader. */
  readonly stop?: {
    readonly runId: string;
    readonly operationId: string;
    readonly status: ExecutionStopOperationStatus;
    readonly stopConfirmed: boolean | null;
    readonly evidenceRef: string | null;
    readonly checkedAtUtcMs: number | null;
    readonly recordsSettled: boolean | null;
    readonly resourcesReleasable: boolean | null;
  } | null;
}

export interface VerificationProjectionFacts {
  /** null means no batch has started; undefined is missing, not pending. */
  readonly batch: { readonly status: VerificationBatchStatus | string } | null;
  readonly machine: Pick<MachineVerificationResult, 'status' | 'machinePassed' | 'category' | 'diagnostic'> | null;
  /** Current results of existing evidence/approval checks, not client declarations. */
  readonly evidence: 'current' | 'invalid' | 'unknown';
  readonly approval: 'allowed' | 'required' | 'unknown';
  readonly classification: CodeAttemptOutcome | null;
  readonly repair: 'authorized' | 'denied' | 'unknown';
}

export const MODEL_FACT_REASONS = ['model_facts_missing', 'model_facts_unknown', 'model_facts_conflict'] as const;
export type ModelFactReason = typeof MODEL_FACT_REASONS[number];
export type Projection<T> =
  | { readonly kind: 'mapped'; readonly value: T; readonly persistentWrite: false }
  | { readonly kind: 'rejected'; readonly reason: ModelFactReason; readonly persistentWrite: false };
export interface RunProjection {
  readonly state: RunState;
  readonly runId: string | null;
  readonly persistedStatus: string | null;
}
export interface VerificationProjection {
  readonly state: VerificationState;
  readonly batchStatus: VerificationBatchStatus | null;
  readonly machinePassed: boolean;
  readonly businessAllowed: boolean;
}

/** Results of existing gates, bound to the identity read in the same transaction.
 * `confirmed` requires current evidence; missing/unknown/expired results never grant permission.
 * This describes adapter output, not an extra budget/lease/authorization algorithm.
 */
export interface TrustedGateResult {
  readonly result: 'confirmed' | 'blocked' | 'unknown';
  readonly reason: string | null;
  readonly evidenceRef: string | null;
  readonly checkedRevision: number;
  readonly validUntilUtcMs: number | null;
}
export interface TrustedSnapshot {
  readonly identity: FactIdentity;
  readonly gates: Readonly<Record<'authorization' | 'budget' | 'occupancy' | 'lease' | 'stop' | 'evidence' | 'git', TrustedGateResult>>;
  readonly run: RunProjectionFacts;
  readonly verification: VerificationProjectionFacts;
  readonly resume: PreparedExecutionResume;
  readonly retryFinal: PreparedFinalizationRetry;
  readonly shutdown: { readonly shutdownSafe: boolean | null; readonly quiesceConfirmed: boolean | null };
}
export interface TrustedFactsReader {
  /** Re-read inside the existing transaction before CAS; no actor memory or log replay. */
  readCurrent(identity: FactIdentity): TrustedSnapshot;
}
export type ControlledNextStep =
  | { readonly kind: 'none' }
  | { readonly kind: 'delegate-resume'; readonly operation: 'execution.resume'; readonly mode: 'workflow' | 'verification-recovery' }
  | { readonly kind: 'create-finalization-run'; readonly historicalRunId: string; readonly scope: FinalizationRetryScope | null }
  | { readonly kind: 'reuse-passed'; readonly operation: 'task.verification.continue' }
  | { readonly kind: 'request-pause' | 'request-stop' | 'drain-host' };
export type ModelDecision<S, R extends string> =
  | { readonly kind: 'allowed'; readonly source: S; readonly target: S; readonly next: ControlledNextStep }
  | { readonly kind: 'rejected'; readonly reason: R; readonly next: { readonly kind: 'none' } };

export const EVENT_OPERATIONS = {
  resume: { operation: 'execution.resume', effect: 'workflow' },
  'retry-verification': { operation: 'execution.resume', effect: 'verification-recovery' },
  'retry-final': { operation: 'execution.retryFinal', effect: 'new-finalization-only-run' },
  'continue-passed': { operation: 'task.verification.continue', effect: 'reuse-current-passed' },
  pause: { operation: 'execution.pause', effect: 'pause-request' },
  stop: { operation: 'execution.cancel', effect: 'stop-request' },
  'graceful-shutdown': { operation: 'host.stop', effect: 'drain-only' },
} as const;
