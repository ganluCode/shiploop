/**
 * P09 Harness Port. Source: phases/p09/features/f07.md §§3–5,7 and
 * phases/p09/designs/f07-migration.md F-001 (fixed managed inputs).
 *
 * This is a contract and pure validation surface, not a second execution service.
 * Core owns authorization, recovery selection, budgets, fencing and Task acceptance.
 * See harness-runtime.md for the mapping to the actual baseline interfaces.
 */
import {
  RUNTIME_EXECUTION_SCHEMA_VERSION, RUNTIME_EVENT_SCHEMA_VERSION, RUNTIME_RESULT_SCHEMA_VERSION,
  RUNTIME_STOP_EVIDENCE_SCHEMA_VERSION, RuntimeError, validateRuntimeCancelReceipt,
  validateRuntimeExecutionRequest,
} from './runtime-execution.js';
import type {
  RuntimeAdapter, RuntimeCancelReceipt, RuntimeEvent, RuntimeExecutionRequest, RuntimeExecutionResult,
  RuntimeNativeSessionReference, RuntimeStopEvidence, RuntimeUsageReport,
} from './runtime-execution.js';
import { RUNTIME_ADAPTER_CONTRACT_VERSION } from './runtime-contract-version.js';
import { isPlainObject } from './validation.js';

/** Method contract version; deliberately independent from every data schema version. */
export const HARNESS_CONTRACT_VERSION = 2;
export const HARNESS_VERSION_MAPPING = Object.freeze({
  harnessContractVersion: HARNESS_CONTRACT_VERSION,
  legacyAdapterContractVersion: RUNTIME_ADAPTER_CONTRACT_VERSION,
  requestSchemaVersion: RUNTIME_EXECUTION_SCHEMA_VERSION,
  eventSchemaVersion: RUNTIME_EVENT_SCHEMA_VERSION,
  resultSchemaVersion: RUNTIME_RESULT_SCHEMA_VERSION,
  stopEvidenceSchemaVersion: RUNTIME_STOP_EVIDENCE_SCHEMA_VERSION,
});

export const HARNESS_CAPABILITY_STATUSES = ['supported', 'unsupported', 'unverified'] as const;
export type HarnessCapabilityStatus = (typeof HARNESS_CAPABILITY_STATUSES)[number];

/** A declaration is not authorization or recovery evidence; absent entries fail closed. */
export interface HarnessCapabilities {
  readonly initialInput: HarnessCapabilityStatus;
  readonly cancel: HarnessCapabilityStatus;
  readonly stop: HarnessCapabilityStatus;
  readonly usage: HarnessCapabilityStatus;
  readonly permissions: Readonly<Record<string, HarnessCapabilityStatus>>;
  readonly isolation: Readonly<Record<string, HarnessCapabilityStatus>>;
  readonly recovery: {
    readonly conversation: HarnessCapabilityStatus;
    readonly checkpoint: HarnessCapabilityStatus;
  };
}

/**
 * prepare resolves/validates only approved inputs; no model, tool or process may start.
 * It retains the entire v1 request, including Core identity, fencing, owner, immutable
 * input references, policy and Core-authorized auto/new/required recovery selection.
 * Concrete adapters must bind this value to their preparation scope and reject drift.
 */
export interface HarnessPreparedExecution {
  readonly request: RuntimeExecutionRequest;
  readonly capabilities: HarnessCapabilities;
}

/** Accepted means input delivery was admitted, not that execution completed. */
export interface HarnessSendReceipt {
  readonly accepted: boolean;
  readonly reason: string | null;
}

export interface HarnessHandle {
  /**
   * Deliver ONLY the prepared Attempt's approved initial input. No replacement body,
   * additional instructions or Chat turns. Reentry must not redeliver the prompt.
   * A v1 bridge invokes legacy start here on the first send, never in Harness start.
   * Unknown delivery outcomes reject; callers must not infer that retry is safe.
   */
  send(): Promise<HarnessSendReceipt>;
  /** Acceptance of cancellation is independent of result and resource stop confirmation. */
  cancel(): Promise<RuntimeCancelReceipt>;
  /** Bounded control; unknown resource state remains confirmed=false, never inferred from idle/exit. */
  stop(): Promise<RuntimeStopEvidence>;
  /** One settlement, independent of event exhaustion and stop evidence; never Task passed. */
  readonly result: Promise<RuntimeExecutionResult>;
  /** Read-only observation, not an additive charge; unavailable usage/cost stays null. */
  usage(): Promise<Readonly<RuntimeUsageReport> | null>;
  /** One consumer; monotonically increasing sequence; exhaustion alone is not completion. */
  readonly events: AsyncIterable<RuntimeEvent>;
  /** Compatibility observation only, with the same independent meaning as v1 stopped. */
  readonly stopped: Promise<RuntimeStopEvidence>;
  /** Native Session IDs are evidence, never replacements for Core execution identity. */
  readonly nativeSession?: RuntimeNativeSessionReference;
  readonly recoveryRecording?: import('./runtime-execution.js').RuntimeHandle['recoveryRecording'];
}

/**
 * Asynchronous failures reject with RuntimeError(kind/reason); never synthesize success.
 * Request/schema validation retains the existing StorageError(kind=validation) boundary.
 * prepare is validation-only. start establishes a handle; send owns initial delivery.
 * No lifecycle method may mutate Core business state or decide Task acceptance.
 */
export interface HarnessAdapter {
  prepare(request: RuntimeExecutionRequest): Promise<HarnessPreparedExecution>;
  start(prepared: HarnessPreparedExecution): Promise<HarnessHandle>;
}

/** Trusted explicit bridge contract; supplying a v1 adapter alone is never sufficient. */
export interface HarnessV1Bridge {
  readonly sourceContractVersion: typeof RUNTIME_ADAPTER_CONTRACT_VERSION;
  readonly targetContractVersion: typeof HARNESS_CONTRACT_VERSION;
  readonly initialInputDelivery: 'legacy_start_on_first_send';
  /** Identity of the injected legacy adapter; prevents accidentally mapping another route. */
  readonly source: RuntimeAdapter;
  /** Already assembled by trusted composition; validation never invokes adapter methods. */
  readonly adapter: HarnessAdapter;
}

function rejectCapabilities(): never {
  throw new RuntimeError('configuration', 'invalid_harness_capabilities');
}
function status(value: unknown): HarnessCapabilityStatus {
  if (value !== 'supported' && value !== 'unsupported' && value !== 'unverified') rejectCapabilities();
  return value;
}
function statusMap(value: unknown): Readonly<Record<string, HarnessCapabilityStatus>> {
  if (!isPlainObject(value) || Object.keys(value).length > 64) rejectCapabilities();
  const entries = Object.entries(value).map(([key, value]) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key)) rejectCapabilities();
    return [key, status(value)] as const;
  });
  return Object.fromEntries(entries);
}

/** Strict, bounded data validation; no provider SDK, process, clock, storage or I/O. */
export function validateHarnessCapabilities(value: unknown): HarnessCapabilities {
  if (!isPlainObject(value)) rejectCapabilities();
  const keys = ['initialInput', 'cancel', 'stop', 'usage', 'permissions', 'isolation', 'recovery'];
  if (Object.keys(value).some(key => !keys.includes(key))) rejectCapabilities();
  const recovery = value.recovery;
  if (!isPlainObject(recovery)
    || Object.keys(recovery).some(key => key !== 'conversation' && key !== 'checkpoint')) rejectCapabilities();
  return {
    initialInput: status(value.initialInput), cancel: status(value.cancel), stop: status(value.stop), usage: status(value.usage),
    permissions: statusMap(value.permissions), isolation: statusMap(value.isolation),
    recovery: { conversation: status(recovery.conversation), checkpoint: status(recovery.checkpoint) },
  };
}

/**
 * Enforce request requirements without authorizing anything or changing recovery mode.
 * Core must already have selected recovery. auto with no source permits a new session;
 * auto with a selected source and required must actually support that recovery kind.
 * RuntimeRecoveryCatalog verified evidence and Core recovery gates remain mandatory.
 */
export function assertHarnessRequirements(request: RuntimeExecutionRequest, value: unknown): void {
  const validated = validateRuntimeExecutionRequest(request);
  const capabilities = validateHarnessCapabilities(value);
  if (capabilities.initialInput !== 'supported') {
    throw new RuntimeError('configuration', 'required_capability_unavailable');
  }
  for (const grant of validated.permissions.grants) {
    if (capabilities.permissions[grant] !== 'supported') {
      throw new RuntimeError('permission', 'required_permission_unavailable');
    }
  }
  if (capabilities.isolation[validated.permissions.isolation] !== 'supported') {
    throw new RuntimeError('permission', 'required_isolation_unavailable');
  }
  const recovery = validated.recovery;
  if (recovery.mode !== 'new' && recovery.source !== undefined && capabilities.recovery[recovery.kind] !== 'supported') {
    throw new RuntimeError('configuration', 'required_recovery_unavailable');
  }
}

/** Same shape, separate semantics: send acceptance is not a cancel or stop observation. */
export function validateHarnessSendReceipt(value: unknown): HarnessSendReceipt {
  return validateRuntimeCancelReceipt(value);
}

function adapterShape(value: unknown): HarnessAdapter {
  if (typeof value !== 'object' || value === null
    || !('prepare' in value) || typeof value.prepare !== 'function'
    || !('start' in value) || typeof value.start !== 'function') {
    throw new RuntimeError('configuration', 'harness_method_missing');
  }
  // Method output data is validated at the execution boundary, not by invoking it here.
  return value as HarnessAdapter;
}

/**
 * Version normalization for trusted injection, not a registry or runtime selector.
 * v1 must enter through the caller's explicit bridge; no Pi or other fallback exists.
 * Trusted static registry/Work assembly consume this normalization without route discovery.
 */
export function validateHarnessAdapter(
  value: unknown,
  bridge?: unknown,
): HarnessAdapter {
  if (!isPlainObject(value) || (value.contractVersion !== HARNESS_CONTRACT_VERSION
    && value.contractVersion !== RUNTIME_ADAPTER_CONTRACT_VERSION)) {
    throw new RuntimeError('configuration', 'contract_version_incompatible');
  }
  if (value.contractVersion === HARNESS_CONTRACT_VERSION) return adapterShape(value.adapter);
  if (bridge === undefined) throw new RuntimeError('configuration', 'legacy_bridge_required');
  const adapter = value.adapter;
  if (typeof adapter !== 'object' || adapter === null || !('start' in adapter) || typeof adapter.start !== 'function') {
    throw new RuntimeError('configuration', 'harness_method_missing');
  }
  if (!isPlainObject(bridge) || bridge.sourceContractVersion !== RUNTIME_ADAPTER_CONTRACT_VERSION
    || bridge.targetContractVersion !== HARNESS_CONTRACT_VERSION
    || bridge.initialInputDelivery !== 'legacy_start_on_first_send' || bridge.source !== adapter) {
    throw new RuntimeError('configuration', 'invalid_legacy_bridge');
  }
  return adapterShape(bridge.adapter);
}

/** Shape only: does not consume promises/events or treat their presence as success. */
export function validateHarnessHandle(value: unknown): HarnessHandle {
  const failure = () => new RuntimeError('protocol', 'harness_handle_invalid');
  if (typeof value !== 'object' || value === null) throw failure();
  const raw = value as Record<string, unknown>;
  for (const method of ['send', 'cancel', 'stop', 'usage']) {
    if (typeof raw[method] !== 'function') throw failure();
  }
  for (const name of ['result', 'stopped']) {
    const promise = raw[name];
    if (typeof promise !== 'object' || promise === null || !('then' in promise) || typeof promise.then !== 'function') throw failure();
  }
  const events = raw.events;
  if (typeof events !== 'object' || events === null || !(Symbol.asyncIterator in events)
    || typeof events[Symbol.asyncIterator] !== 'function') throw failure();
  return value as HarnessHandle;
}

export type HarnessLifecycleOperation = 'prepare' | 'start' | 'send' | 'cancel' | 'stop' | 'events_end' | 'result';
export type HarnessLifecycleState = 'unprepared' | 'prepared' | 'started' | 'sent' | 'terminal';

/**
 * Pure protocol trace validation, NOT a controller or durable execution fact source.
 * Entries denote successful operations/observations; failures are rejected Promises,
 * never successful entries. Repeated send is admission replay, not another input.
 * cancel/stop/events_end do not establish a result. A result may precede event exhaustion.
 */
export function validateHarnessLifecycle(operations: readonly string[]): HarnessLifecycleState {
  let state: HarnessLifecycleState = 'unprepared';
  let eventsEnded = false;
  const invalid = () => { throw new RuntimeError('protocol', 'invalid_harness_lifecycle'); };
  for (const operation of operations) {
    switch (operation) {
      case 'prepare':
        if (state !== 'unprepared') invalid();
        state = 'prepared';
        break;
      case 'start':
        if (state !== 'prepared') invalid();
        state = 'started';
        break;
      case 'send':
        if (state !== 'started' && state !== 'sent') invalid();
        state = 'sent';
        break;
      case 'result':
        // Cancellation/failure may settle a handle before initial delivery succeeds.
        if (state !== 'started' && state !== 'sent') invalid();
        state = 'terminal';
        break;
      case 'events_end':
        if (state !== 'started' && state !== 'sent' && state !== 'terminal') invalid();
        if (eventsEnded) invalid();
        eventsEnded = true;
        break;
      case 'cancel':
      case 'stop':
        if (state !== 'started' && state !== 'sent' && state !== 'terminal') invalid();
        break;
      default: invalid();
    }
  }
  return state;
}
