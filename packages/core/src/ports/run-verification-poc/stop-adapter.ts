import type { ExecutionCancelInput, ExecutionCancelResult, RunRecord } from '../execution-store.js';
import type { ExecutionStopOperationRecord } from '../execution-store.js';
import type { RunProjectionFacts, RunState } from './contract.js';
import { projectRun } from './compatibility.js';
import { decideRunTransition } from './run-machine.js';
import { StorageError } from '../errors.js';

/** The owning command transaction still owns CAS, no-process cancellation and all receipts. */
export function guardRunCancel(input: ExecutionCancelInput,
  readRun: (projectId: string, runId: string) => RunRecord,
  primitive: (input: ExecutionCancelInput) => ExecutionCancelResult, nowUtcMs: number): ExecutionCancelResult {
  if (input.targetKind !== 'run') return primitive(input);
  const run = readRun(input.projectId, input.targetId);
  // Preserve original revision/replay/terminal/uncertainty precedence.
  if (run.revision !== input.expectedRevision || ['cancelled', 'succeeded', 'failed', 'cancelling', 'interrupted'].includes(run.status)) return primitive(input);
  const projection = projectRun({ phase: 'persisted', run: { id: run.id, status: run.status } });
  if (projection.kind === 'rejected') throw new StorageError('conflict', 'execution.cancel', 'Unknown cancel facts', { details: { reason: projection.reason } });
  const decision = decideRunTransition(projection.value.state, { type: 'stop' }, { runId: run.id, nowUtcMs, gates: {} });
  if (decision.kind !== 'allowed' || decision.target !== 'stopping') throw new StorageError('conflict', 'execution.cancel', 'Cancel differs from model', { details: { reason: 'model_facts_conflict' } });
  const result = primitive(input);
  // cancelled here is the existing no-process intent settlement, not model stop proof.
  if (!result.changed || !['cancelling', 'cancelled'].includes(result.status) || result.revision !== run.revision + 1 || !result.stopOperationId) {
    throw new StorageError('conflict', 'execution.cancel', 'Cancel primitive differs', { details: { reason: 'model_facts_conflict' } });
  }
  return result;
}

/** Separate facts: accepting cancellation or observing exit never grants release. */
export interface StopProgress {
  readonly requestAccepted: boolean;
  readonly processesStopped: boolean | null;
  readonly recordsSettled: boolean | null;
  readonly resourcesReleasable: boolean | null;
}

/** Consumes only results of the existing stop/lifecycle/resource ports. No effects or retained state. */
export function decideStopObservation(operation: ExecutionStopOperationRecord, progress: StopProgress,
  evidenceRef: string, checkedAtUtcMs: number, source: RunState = 'stopping') {
  const confirmed = progress.requestAccepted && progress.processesStopped === true
    && progress.recordsSettled === true && progress.resourcesReleasable === true;
  return decideRunTransition(source, { type: 'stop-observed' }, {
    runId: operation.runId ?? operation.targetId, nowUtcMs: checkedAtUtcMs,
    gates: { stop: { result: confirmed ? 'confirmed' : 'blocked', reason: confirmed ? null : 'stop_not_confirmed',
      evidenceRef, checkedRevision: operation.revision, validUntilUtcMs: null } },
  });
}

/** Reconstruct from the current store on each shutdown. A drain intent preserves the Run state. */
export function observeRunShutdown(facts: RunProjectionFacts, nowUtcMs: number): RunState {
  const projection = projectRun(facts);
  if (projection.kind === 'rejected') throw new StorageError('conflict', 'execution.shutdown', 'Unknown shutdown facts', {
    details: { reason: projection.reason },
  });
  const source = projection.value.state;
  const decision = decideRunTransition(source, { type: 'graceful-shutdown' }, {
    runId: projection.value.runId ?? '', nowUtcMs, gates: {},
  });
  if (decision.kind !== 'allowed' || decision.target !== source || decision.next.kind !== 'drain-host') {
    throw new StorageError('conflict', 'execution.shutdown', 'Model drain differs', { details: { reason: 'model_facts_conflict' } });
  }
  return source;
}
