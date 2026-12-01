import { createMachine } from 'xstate';
import type { MachineVerificationResult } from '../verification-aggregate.js';
import type { CodeAttemptOutcome } from '../code-attempt-budget.js';
import type { ControlledNextStep, VerificationEvent, VerificationState } from './contract.js';
import { projectVerification } from './compatibility.js';

/** Identity is supplied by the trusted fact reader, not by observation events. */
export interface VerificationModelIdentity {
  readonly projectId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly owner: string;
  readonly hostInstanceId: string;
  readonly executionVersion: number;
  readonly verificationBatchId: string;
}
export interface VerificationModelFacts {
  readonly identity: VerificationModelIdentity;
  readonly currentIdentity: VerificationModelIdentity;
  readonly machine: MachineVerificationResult | null;
  readonly classification: CodeAttemptOutcome | null;
  readonly evidence: 'current' | 'invalid' | 'unknown';
  readonly approval: 'allowed' | 'required' | 'unknown';
  /** Existing combined authorization and budget decision. */
  readonly repair: 'authorized' | 'denied' | 'unknown';
  readonly stop: 'confirmed' | 'unknown' | 'cancelled';
  readonly observationDigest: string | null;
}
type Reason = string;
type Decision =
  | { readonly kind: 'allowed'; readonly source: VerificationState; readonly target: VerificationState; readonly next: ControlledNextStep; readonly reason: Reason | null; readonly machine: MachineVerificationResult | null }
  | { readonly kind: 'rejected'; readonly reason: Reason; readonly next: { readonly kind: 'none' } };
const none = { kind: 'none' } as const;
const reject = (reason: Reason): Decision => ({ kind: 'rejected', reason, next: none });

/** XState contains the topology; decision facts are re-read by the caller. */
export function createVerificationMachine() {
  return createMachine({ types: {} as { events: { type: 'start' } | { type: 'retry-verification' } | { type: 'finish'; target: VerificationState } | { type: 'continue-passed'; target: VerificationState } }, id: 'verification', initial: 'pending', states: {
    pending: { on: { start: 'running' } },
    running: { on: { finish: [
      { target: 'passed', guard: ({ event }) => event.target === 'passed' },
      { target: 'failed', guard: ({ event }) => event.target === 'failed' },
      { target: 'repair_required', guard: ({ event }) => event.target === 'repair_required' },
      { target: 'manual_approval_required', guard: ({ event }) => event.target === 'manual_approval_required' },
      { target: 'error', guard: ({ event }) => event.target === 'error' },
      { target: 'inconclusive', guard: ({ event }) => event.target === 'inconclusive' },
    ] } },
    passed: { on: { 'retry-verification': 'passed' } },
    failed: { on: { 'retry-verification': 'failed' } },
    repair_required: { on: { 'retry-verification': 'repair_required' } },
    manual_approval_required: { on: { 'continue-passed': [
      { target: 'passed', guard: ({ event }) => event.target === 'passed' },
      { target: 'manual_approval_required', guard: ({ event }) => event.target === 'manual_approval_required' },
      { target: 'inconclusive', guard: ({ event }) => event.target === 'inconclusive' },
    ], 'retry-verification': 'manual_approval_required' } },
    error: { on: { 'retry-verification': 'error' } },
    inconclusive: { on: { 'retry-verification': 'inconclusive' } },
  } });
}

function sameIdentity(a: VerificationModelIdentity, b: VerificationModelIdentity | undefined): boolean {
  return b !== undefined && (Object.keys(a) as (keyof VerificationModelIdentity)[])
    .every(key => a[key] !== '' && a[key] != null && a[key] === b[key]);
}

export function decideVerificationTransition(source: VerificationState, event: VerificationEvent, facts: VerificationModelFacts): Decision {
  const transitions = createVerificationMachine().getStateNodeById(`verification.${source}`).transitions.get(event.type);
  if (!transitions?.length) return reject('event_not_allowed');
  const allowed = (target: VerificationState, reason: string | null = null, next: ControlledNextStep = none): Decision =>
    ({ kind: 'allowed', source, target, reason, next, machine: facts.machine });
  if (event.type === 'start') return allowed('running');
  if (!sameIdentity(facts.identity, facts.currentIdentity)) return reject('identity_mismatch');
  if (event.type === 'retry-verification') {
    if (facts.stop !== 'confirmed') return reject('stop_not_confirmed');
    return allowed(source, null, { kind: 'delegate-resume', operation: 'execution.resume', mode: 'verification-recovery' });
  }
  if (!('verificationBatchId' in event) || event.verificationBatchId !== facts.identity.verificationBatchId) return reject('identity_mismatch');
  if (event.type === 'finish' && event.executionVersion !== facts.identity.executionVersion) return reject('identity_mismatch');
  if (event.type === 'continue-passed' && (event.observationDigest !== facts.observationDigest || !facts.observationDigest)) return reject('identity_mismatch');
  if (!facts.machine) return reject('model_facts_missing');
  if (facts.stop !== 'confirmed') return allowed('inconclusive', facts.stop === 'cancelled' ? 'cancelled' : 'stop_unknown');
  if (facts.evidence !== 'current') return allowed('inconclusive', `evidence_${facts.evidence}`);
  if (facts.approval === 'unknown') return allowed('inconclusive', 'approval_unknown');
  const projection = projectVerification({ batch: { status: facts.machine.status }, machine: facts.machine,
    classification: facts.classification, evidence: facts.evidence, approval: facts.approval, repair: facts.repair });
  if (projection.kind === 'rejected') return reject(projection.reason);
  const target = projection.value.state;
  if (event.type === 'continue-passed') {
    if (facts.machine.status !== 'passed') return reject('passed_evidence_required');
    return allowed(target, target === 'manual_approval_required' ? 'approval_required' : null,
      target === 'passed' ? { kind: 'reuse-passed', operation: 'task.verification.continue' } : none);
  }
  return allowed(target, target === 'passed' ? null : target === 'manual_approval_required' ? 'approval_required' : facts.machine.category);
}
