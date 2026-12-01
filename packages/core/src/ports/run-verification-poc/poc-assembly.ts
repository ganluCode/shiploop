import type { StructuredLogger } from '../structured-log.js';

/** F-009 的受信装配开关；不属于 settings、命令 payload 或 wire schema。 */
export interface RunVerificationPocSwitch {
  readonly enabled: boolean;
}

export function createPocSwitch(input: unknown = {}): RunVerificationPocSwitch {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('PoC assembly options are required');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (key !== 'enabled') throw new TypeError('Unknown PoC assembly option');
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new TypeError('PoC enabled must be boolean');
  return Object.freeze({ enabled: raw.enabled === true });
}

export interface PocTransitionObservation {
  readonly projectId: string | null;
  readonly featureId: string | null;
  readonly taskId: string | null;
  readonly runId: string | null;
  readonly attemptId: string | null;
  readonly sessionId: string | null;
  readonly revision: number | null;
  readonly transition: string;
  readonly sourceState: string;
  readonly targetState: string;
  readonly reasonCode: string | null;
  readonly executionVersion?: number | null;
}

export interface PocObservationSink {
  write(record: Readonly<Record<string, unknown>>): void | Promise<void>;
}

export interface PocObservation {
  transition(input: PocTransitionObservation): void;
  rejection(input: Omit<PocTransitionObservation, 'reasonCode'> & { readonly reasonCode: string }): void;
}

const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const CODE = /^[a-z][a-z0-9_.-]{0,127}$/;
function identity(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : IDENTITY.test(value) ? value : null;
}
function reason(value: string | null): string | null {
  return value === null ? null : CODE.test(value) ? value : 'model_facts_unknown';
}
function project(input: PocTransitionObservation): Readonly<Record<string, unknown>> {
  if (input === null || typeof input !== 'object') throw new TypeError('Invalid transition observation');
  if (typeof input.transition !== 'string' || !CODE.test(input.transition)
    || typeof input.sourceState !== 'string' || !CODE.test(input.sourceState)
    || typeof input.targetState !== 'string' || !CODE.test(input.targetState)) throw new TypeError('Invalid transition observation');
  if (input.revision !== null && (!Number.isSafeInteger(input.revision) || input.revision < 1)) throw new TypeError('Invalid transition revision');
  if (input.executionVersion !== undefined && input.executionVersion !== null
    && (!Number.isSafeInteger(input.executionVersion) || input.executionVersion < 1)) throw new TypeError('Invalid execution version');
  return Object.freeze({
    event: 'execution.model.transition',
    projectId: identity(input.projectId), featureId: identity(input.featureId), taskId: identity(input.taskId),
    runId: identity(input.runId), attemptId: identity(input.attemptId), sessionId: identity(input.sessionId),
    revision: input.revision, ...(input.executionVersion === undefined ? {} : { executionVersion: input.executionVersion }),
    transition: input.transition, sourceState: input.sourceState, targetState: input.targetState, reasonCode: reason(input.reasonCode),
  });
}

/**
 * P09-2 safe logging port adapter. It accepts detached allowlisted summaries only;
 * a sink failure is deliberately invisible to the business decision.
 */
export function createPocObservation(sink: PocObservationSink | StructuredLogger): PocObservation {
  const write = (record: Readonly<Record<string, unknown>>): void => {
    try {
      if ('log' in sink) sink.log('info', 'execution.model.transition', record);
      else {
        const pending = sink.write(record);
        if (pending) void Promise.resolve(pending).catch(() => undefined);
      }
    } catch { /* Observation is best effort and never changes the decision. */ }
  };
  return Object.freeze({
    transition(input: PocTransitionObservation) {
      try { write(project(input)); } catch { /* invalid diagnostic input is non-authoritative */ }
    },
    rejection(input: Omit<PocTransitionObservation, 'reasonCode'> & { readonly reasonCode: string }) {
      try { write(project(input)); } catch { /* invalid diagnostic input is non-authoritative */ }
    },
  });
}

/** Maps an internal model rejection through the existing Core public error contract. */
export function modelRejection(operation: string, reasonCode: string): import('../commands.js').PublicError {
  const safe = CODE.test(reasonCode) ? reasonCode : 'model_facts_unknown';
  return new (requirePublicError())('conflict', operation, undefined, { details: { reason: safe } });
}
function requirePublicError(): typeof import('../commands.js').PublicError {
  // Kept as a local function to make this registration module side-effect free.
  // The import is still statically resolved by TypeScript/ESM.
  return PublicError;
}
import { PublicError } from '../commands.js';
