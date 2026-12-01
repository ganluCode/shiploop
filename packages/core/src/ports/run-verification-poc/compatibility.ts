import { EXECUTION_RUN_STATUSES } from '../execution-store.js';
import type { ExecutionRunStatus } from '../execution-store.js';
import { VERIFICATION_BATCH_STATUSES } from '../verification-store.js';
import type { ModelFactReason, Projection, RunState, RunProjection, RunProjectionFacts, VerificationProjection, VerificationProjectionFacts, VerificationState } from './contract.js';

/** Complete compile-time mapping; cancelled still requires corroborating stop facts below. */
export const RUN_STORAGE_MAPPING = {
  queued: 'queued', running: 'running', pausing: 'pausing', paused: 'paused',
  cancelling: 'stopping', cancelled: 'stopped', succeeded: 'completed', failed: 'failed', interrupted: 'interrupted',
} as const satisfies Readonly<Record<ExecutionRunStatus, RunState>>;
const reject = (reason: ModelFactReason) => ({ kind: 'rejected', reason, persistentWrite: false } as const);
const mapped = <T>(value: T): Projection<T> => ({ kind: 'mapped', value, persistentWrite: false });

/** Read-only interpretation, never an authorization or a persistent target update. */
export function projectRun(facts: RunProjectionFacts): Projection<RunProjection> {
  if (!facts || facts.run === undefined || facts.phase === undefined) return reject('model_facts_missing');
  if (facts.phase !== 'persisted' && facts.phase !== 'preflight') return reject('model_facts_unknown');
  const { run, stop } = facts;
  if (run === null) {
    if (stop) return reject('model_facts_conflict');
    return facts.phase === 'preflight'
      ? mapped({ state: 'preflight', runId: null, persistedStatus: null }) : reject('model_facts_missing');
  }
  if (!run.id || !run.status) return reject('model_facts_missing');
  if (!EXECUTION_RUN_STATUSES.some(status => status === run.status)) return reject('model_facts_unknown');
  if (stop) {
    if (stop.runId !== run.id) return reject('model_facts_conflict');
    if (!['stopping', 'stopped', 'uncertain'].includes(stop.status)) return reject('model_facts_unknown');
    if (!['cancelled', 'cancelling', 'interrupted'].includes(run.status)) return reject('model_facts_conflict');
  }
  if (run.status === 'cancelled') {
    if (!stop || !stop.operationId) return reject('model_facts_missing');
    if (stop.stopConfirmed === false || stop.recordsSettled === false || stop.resourcesReleasable === false
      || stop.status !== 'stopped') return reject('model_facts_conflict');
    if (stop.stopConfirmed !== true || stop.recordsSettled !== true || stop.resourcesReleasable !== true) return reject('model_facts_unknown');
    if (!stop.evidenceRef || stop.checkedAtUtcMs == null) return reject('model_facts_missing');
    if (!Number.isSafeInteger(stop.checkedAtUtcMs) || stop.checkedAtUtcMs < 0) return reject('model_facts_conflict');
  }
  if (facts.phase === 'preflight' && run.status !== 'queued') return reject('model_facts_conflict');
  // Narrow using the exhaustive table only after recognizing the persisted enum.
  const state = RUN_STORAGE_MAPPING[run.status as ExecutionRunStatus];
  return mapped({ state: facts.phase === 'preflight' ? 'preflight' : state, runId: run.id, persistedStatus: run.status });
}

export function projectVerification(facts: VerificationProjectionFacts): Projection<VerificationProjection> {
  if (!facts || facts.batch === undefined || facts.machine === undefined) return reject('model_facts_missing');
  const { batch, machine } = facts;
  if (batch === null) {
    if (machine !== null || facts.classification !== null) return reject('model_facts_conflict');
    return mapped({ state: 'pending', batchStatus: null, machinePassed: false, businessAllowed: false });
  }
  const status = VERIFICATION_BATCH_STATUSES.find(status => status === batch.status);
  if (status === undefined) return reject('model_facts_unknown');
  if (status === 'running') {
    if (machine !== null) return reject('model_facts_conflict');
    return mapped({ state: 'running', batchStatus: status, machinePassed: false, businessAllowed: false });
  }
  if (machine === null || facts.classification == null) return reject('model_facts_missing');
  if (machine.status !== status || machine.machinePassed !== (status === 'passed')
    || (status === 'passed' && (machine.category !== 'passed' || machine.diagnostic || facts.classification !== 'passed'))
    || (status !== 'passed' && facts.classification === 'passed')) return reject('model_facts_conflict');
  if (!['passed', 'code_failure', 'non_code_failure'].includes(facts.classification)) return reject('model_facts_unknown');
  if (facts.evidence === undefined || facts.approval === undefined) return reject('model_facts_missing');
  if (!['current', 'invalid'].includes(facts.evidence) || !['allowed', 'required'].includes(facts.approval)) return reject('model_facts_unknown');
  if (facts.evidence !== 'current') return reject('model_facts_conflict');
  let state: VerificationState = status;
  if (facts.approval === 'required') state = 'manual_approval_required';
  else if (status === 'failed' && facts.classification === 'code_failure') {
    if (facts.repair === undefined) return reject('model_facts_missing');
    if (!['authorized', 'denied'].includes(facts.repair)) return reject('model_facts_unknown');
    if (facts.repair === 'authorized') state = 'repair_required';
  }
  return mapped({ state, batchStatus: status, machinePassed: machine.machinePassed,
    businessAllowed: state === 'passed' });
}
