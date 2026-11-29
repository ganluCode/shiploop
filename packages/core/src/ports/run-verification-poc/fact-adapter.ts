import { projectRun } from './compatibility.js';
import type { RunRecord, ExecutionPauseInput, ExecutionPauseResult } from '../execution-store.js';
import type { AttemptRecord } from '../attempt-store.js';
import type { VerificationBatchRecord } from '../verification-store.js';
import { StorageError } from '../errors.js';
import type { TransitionFacts } from './transaction-guard.js';
import { assertModelTransition } from './transaction-guard.js';
import { decideRunTransition } from './run-machine.js';

/** Select only persisted identity/reference fields. Never copy a payload, log or permission assertion. */
export function adaptTransitionFacts(
  run: Pick<RunRecord, 'projectId' | 'featureId' | 'batchId' | 'id' | 'revision' | 'status'>,
  attempt: Pick<AttemptRecord, 'projectId' | 'featureId' | 'runId' | 'taskId' | 'id' | 'executionVersion' | 'owner' | 'hostInstanceId' | 'inputRef' | 'diagnosticRef'> | null,
  verification: Pick<VerificationBatchRecord, 'projectId' | 'featureId' | 'runId' | 'taskId' | 'attemptId' | 'id' | 'executionVersion' | 'revision' | 'codeDigest' | 'policyDigest'> | null,
): TransitionFacts {
  const conflict = () => { throw new StorageError('conflict', 'execution.model', 'Stored model identity differs', { details: { reason: 'model_facts_conflict' } }); };
  if (attempt && (attempt.projectId !== run.projectId || attempt.featureId !== run.featureId || attempt.runId !== run.id)) conflict();
  if (verification && (!attempt || verification.projectId !== run.projectId || verification.featureId !== run.featureId
    || verification.runId !== run.id || verification.attemptId !== attempt.id || verification.taskId !== attempt.taskId
    || verification.executionVersion !== attempt.executionVersion)) conflict();
  return {
    identity: { projectId: run.projectId, featureId: run.featureId, batchId: run.batchId, runId: run.id, runRevision: run.revision,
      attemptId: attempt?.id ?? null, executionVersion: attempt?.executionVersion ?? null, owner: attempt?.owner ?? null,
      hostInstanceId: attempt?.hostInstanceId ?? null, verificationBatchId: verification?.id ?? null,
      verificationRevision: verification?.revision ?? null, codeDigest: verification?.codeDigest ?? null,
      policyDigest: verification?.policyDigest ?? null, environmentDigest: null,
      evidenceRefs: attempt ? [attempt.inputRef, ...(attempt.diagnosticRef ? [attempt.diagnosticRef] : [])] : [] },
    // Stop evidence is deliberately not inferred from status, observations or caller assertions.
    run: { phase: 'persisted', run: { id: run.id, status: run.status } },
  };
}

export interface PauseFactReader { read(projectId: string, runId: string): TransitionFacts }
/** Called only inside the owning short transaction. The primitive owns CAS/events; callers own rollback. */
export function guardRunPause(input: ExecutionPauseInput, reader: PauseFactReader,
  primitive: (input: ExecutionPauseInput) => ExecutionPauseResult, nowUtcMs: number): ExecutionPauseResult {
  if (input.targetKind !== 'run') return primitive(input);
  const prepared = reader.read(input.projectId, input.targetId);
  // Other control/replay branches retain the original primitive's semantics.
  const knownStatuses = ['queued', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted'];
  if (!knownStatuses.includes(prepared.run.run?.status ?? '')) {
    const projection = projectRun(prepared.run);
    throw new StorageError('conflict', 'execution.pause', 'Unknown stored facts', { details: { reason: projection.kind === 'rejected' ? projection.reason : 'model_facts_unknown' } });
  }
  if (!['queued', 'running'].includes(prepared.run.run?.status ?? '')) return primitive(input);
  const expected = { ...prepared.identity, projectId: input.projectId, runId: input.targetId, runRevision: input.expectedRevision };
  const target = prepared.identity.attemptId === null ? 'paused' : 'pausing';
  assertModelTransition(expected, () => reader.read(input.projectId, input.targetId), 'run', target, current => {
    const source = current.run.run?.status === 'queued' ? 'queued' : 'running';
    const snapshot = { nowUtcMs, runId: input.targetId, gates: {} };
    const pause = decideRunTransition(source, { type: 'pause' }, snapshot);
    if (pause.kind !== 'allowed' || target === 'pausing') return pause;
    const boundary = decideRunTransition(pause.target, { type: 'pause-boundary' }, snapshot);
    return boundary.kind === 'allowed' ? { ...boundary, source } : boundary;
  });
  const result = primitive(input);
  if (!result.changed || result.status !== target || result.revision !== input.expectedRevision + 1) {
    throw new StorageError('conflict', 'execution.pause', 'Primitive target differs from model', { details: { reason: 'model_facts_conflict' } });
  }
  return result;
}


import type { FinalizationRetryScope } from '../finalization-retry.js';
import type { RunGateSnapshot } from './run-machine.js';
import { RUN_STORAGE_MAPPING } from './compatibility.js';
/** Pure topology check after the original trusted eligibility gates. No allocation or historical write. */
export function assertFinalizationRetryModel(run: RunRecord, scope: FinalizationRetryScope,
  gates: RunGateSnapshot['gates'], nowUtcMs: number) {
  const conflict = (): never => { throw new StorageError('conflict', 'execution.retryFinal', 'Finalization model differs', { details: { reason: 'model_facts_conflict' } }); };
  if (!scope || scope.kind !== 'finalization-only' || scope.historicalRunId !== run.id || scope.historicalBatchId !== run.batchId
    || scope.historicalRunStatus !== run.status || scope.codingTaskIds.length !== 0 || scope.runtimeStarts !== 0 || scope.newAttempts !== 0) conflict();
  const source = RUN_STORAGE_MAPPING[run.status];
  if (!['failed', 'completed', 'stopped'].includes(source)) conflict();
  const decision = decideRunTransition(source, { type: 'retry-final', historicalRunId: run.id },
    { runId: run.id, nowUtcMs, gates, retryFinalScope: scope });
  if (decision.kind !== 'allowed' || decision.target !== source || decision.next.kind !== 'create-finalization-run'
    || decision.next.historicalRunId !== run.id || decision.next.scope !== scope) return conflict();
  return decision;
}
