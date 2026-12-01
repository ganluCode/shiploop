import { createMachine } from 'xstate';
import type { FinalizationRetryScope } from '../finalization-retry.js';
import type {
  ControlledNextStep,
  ModelDecision,
  RunState,
  TrustedGateResult,
} from './contract.js';

export const RUN_MODEL_STATES = [
  'queued', 'preflight', 'running', 'pausing', 'paused', 'stopping', 'stopped',
  'interrupted', 'failed', 'completed',
] as const satisfies readonly RunState[];
export type RunModelState = typeof RUN_MODEL_STATES[number];

export type RunModelEvent =
  | { readonly type: 'preflight' | 'dispatch' | 'pause' | 'pause-boundary' | 'resume' | 'stop' | 'stop-observed' | 'complete' | 'fail' | 'recover' | 'graceful-shutdown' }
  | { readonly type: 'retry-final'; readonly historicalRunId: string };

export type RunGateName = 'authorization' | 'budget' | 'occupancy' | 'lease' | 'stop' | 'evidence' | 'git';
export interface RunGateSnapshot {
  readonly nowUtcMs: number;
  readonly runId: string;
  readonly gates: Readonly<Partial<Record<RunGateName, TrustedGateResult>>>;
  /** Prepared by the existing finalization planner; this model never computes it. */
  readonly retryFinalScope?: FinalizationRetryScope | null;
}

export type RunRejectionReason =
  | 'event_not_allowed'
  | 'already_terminal'
  | 'pause_already_requested'
  | 'stop_already_requested'
  | 'gate_not_confirmed'
  | 'gate_expired'
  | 'stop_not_confirmed'
  | 'retry_final_identity_mismatch';

const noStep = { kind: 'none' } as const;
const terminalStates = new Set<RunModelState>(['stopped', 'failed', 'completed']);
const resumeGates: readonly RunGateName[] = ['authorization', 'budget', 'occupancy', 'lease'];
const dispatchGates: readonly RunGateName[] = ['authorization', 'budget', 'occupancy', 'lease'];
const retryFinalGates: readonly RunGateName[] = ['authorization', 'budget', 'occupancy', 'lease', 'evidence', 'git'];

/**
 * XState supplies only the finite topology. No actor is started and no transition
 * action performs I/O; gates and next steps are evaluated by decideRunTransition.
 */
export function createRunMachine() {
  return createMachine({
    id: 'run',
    initial: 'queued',
    states: {
      queued: { on: { preflight: 'preflight', dispatch: 'running', pause: 'pausing', stop: 'stopping', 'graceful-shutdown': 'queued' } },
      preflight: { on: { dispatch: 'running', pause: 'pausing', stop: 'stopping', 'graceful-shutdown': 'preflight' } },
      running: { on: { pause: 'pausing', stop: 'stopping', complete: 'completed', fail: 'failed', 'graceful-shutdown': 'running' } },
      pausing: { on: { 'pause-boundary': 'paused', stop: 'stopping', 'graceful-shutdown': 'pausing' } },
      // Resume only queues the existing Run; dispatch separately starts work.
      paused: { on: { resume: 'queued', stop: 'stopping', 'graceful-shutdown': 'paused' } },
      stopping: { on: { 'stop-observed': 'stopped', 'graceful-shutdown': 'stopping' } },
      stopped: { on: { 'retry-final': 'stopped', 'graceful-shutdown': 'stopped' } },
      interrupted: { on: { recover: 'queued', stop: 'stopping', 'graceful-shutdown': 'interrupted' } },
      failed: { on: { 'retry-final': 'failed', 'graceful-shutdown': 'failed' } },
      completed: { on: { 'retry-final': 'completed', 'graceful-shutdown': 'completed' } },
    },
  });
}

function gateReason(gate: TrustedGateResult | undefined, nowUtcMs: number): RunRejectionReason | null {
  if (gate === undefined || gate.result !== 'confirmed') return 'gate_not_confirmed';
  if (gate.validUntilUtcMs !== null && gate.validUntilUtcMs <= nowUtcMs) return 'gate_expired';
  return null;
}

function requireGates(input: RunGateSnapshot, names: readonly RunGateName[]): RunRejectionReason | null {
  for (const name of names) {
    const reason = gateReason(input.gates[name], input.nowUtcMs);
    if (reason !== null) return reason;
  }
  return null;
}

function allowed(source: RunModelState, target: RunModelState, next: ControlledNextStep): ModelDecision<RunModelState, RunRejectionReason> {
  return { kind: 'allowed', source, target, next };
}
function rejected(reason: RunRejectionReason): { readonly kind: 'rejected'; readonly reason: RunRejectionReason; readonly next: { readonly kind: 'none' } } {
  return { kind: 'rejected', reason, next: noStep };
}

/** Decide one event against one committed snapshot. The input is never mutated or retained. */
export function decideRunTransition(
  source: RunModelState,
  event: RunModelEvent,
  input: RunGateSnapshot,
): ModelDecision<RunModelState, RunRejectionReason> {
  const machine = createRunMachine();
  const transition = machine.getStateNodeById(`run.${source}`).transitions.get(event.type)?.[0];
  const target = (transition?.target?.[0]?.key ?? source) as RunModelState;
  if (target === source && event.type !== 'graceful-shutdown' && event.type !== 'retry-final') {
    return source === 'pausing' && event.type === 'pause'
      ? rejected('pause_already_requested')
      : source === 'stopping' && event.type === 'stop'
        ? rejected('stop_already_requested')
        : terminalStates.has(source) && ['resume', 'pause', 'stop'].includes(event.type)
          ? rejected('already_terminal')
          : rejected('event_not_allowed');
  }
  if (event.type === 'graceful-shutdown') return allowed(source, source, { kind: 'drain-host' });
  if (event.type === 'retry-final') {
    if (!terminalStates.has(source)) return rejected('event_not_allowed');
    if (event.historicalRunId !== input.runId) return rejected('retry_final_identity_mismatch');
    const gateFailure = requireGates(input, retryFinalGates);
    return gateFailure === null
      ? allowed(source, source, { kind: 'create-finalization-run', historicalRunId: input.runId, scope: input.retryFinalScope ?? null })
      : rejected(gateFailure);
  }
  if (event.type === 'resume' || event.type === 'recover') {
    const gateFailure = requireGates(input, resumeGates);
    if (gateFailure !== null) return rejected(gateFailure);
    return allowed(source, target, { kind: 'delegate-resume', operation: 'execution.resume', mode: event.type === 'recover' ? 'verification-recovery' : 'workflow' });
  }
  if (event.type === 'dispatch') {
    const gateFailure = requireGates(input, dispatchGates);
    if (gateFailure !== null) return rejected(gateFailure);
    return allowed(source, target, noStep);
  }
  if (event.type === 'stop-observed') {
    const stop = input.gates.stop;
    if (target === 'stopped' && gateReason(stop, input.nowUtcMs) === null && stop?.evidenceRef !== null && stop?.evidenceRef !== undefined) {
      return allowed(source, target, noStep);
    }
    return rejected('stop_not_confirmed');
  }
  if (event.type === 'pause') return allowed(source, target, { kind: 'request-pause' });
  if (event.type === 'stop') return allowed(source, target, { kind: 'request-stop' });
  if (event.type === 'complete') {
    const gateFailure = requireGates(input, ['evidence']);
    return gateFailure === null ? allowed(source, target, noStep) : rejected(gateFailure);
  }
  return allowed(source, target, noStep);
}
