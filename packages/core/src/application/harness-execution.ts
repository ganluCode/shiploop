/** Process-local admission within one trusted scope. No persistence, eviction or automatic retry. */
import { controlHarness, harnessWithin } from './harness-control.js';
import type { HarnessAdapter, HarnessCapabilities, HarnessHandle, HarnessSendReceipt } from '../ports/harness-runtime.js';
import { assertHarnessRequirements, validateHarnessCapabilities, validateHarnessHandle, validateHarnessSendReceipt } from '../ports/harness-runtime.js';
import type { RuntimeCancelReceipt, RuntimeExecutionRequest, RuntimeHandle, RuntimeUsageReport } from '../ports/runtime-execution.js';
import { isRuntimeError, RuntimeError, validateRuntimeExecutionRequest, validateRuntimeUsageReport } from '../ports/runtime-execution.js';
import { stableStringify } from '../ports/feature-plan.js';
import type { RuntimeAdapterDescriptor } from '../ports/runtime-registry.js';
import type { RuntimeSession } from './runtime-execution.js';

export interface HarnessScopeOptions {
  /** Trusted injection; registry/production route composition is owned by the caller. */
  readonly runtimeId: string;
  readonly adapter: HarnessAdapter;
  readonly capabilities: HarnessCapabilities;
  /** Hard admission bound; terminal identities are retained for the entire scope. */
  readonly maxExecutions: number;
}
export interface HarnessSession extends RuntimeSession {
  stop(): Promise<import('../ports/runtime-execution.js').RuntimeStopEvidence>;
  send(): Promise<HarnessSendReceipt>;
  usage(): Promise<Readonly<RuntimeUsageReport> | null>;
}
export interface HarnessExecutionScope {
  start(request: unknown): Promise<HarnessSession>;
  send(request: unknown): Promise<HarnessSendReceipt>;
  cancel(request: unknown): Promise<RuntimeCancelReceipt>;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function failure(reason: string): RuntimeError { return new RuntimeError('protocol', reason); }
function adapterFailure(error: unknown, reason: string): unknown {
  return isRuntimeError(error) ? error : new RuntimeError('process', reason, { cause: error });
}
interface Admission {
  readonly identity: string;
  readonly input: string;
  readonly cancelled: Promise<never>;
  abort(): void;
  isCancelled: boolean;
  terminal: boolean;
  handle?: HarnessHandle;
  session?: HarnessSession;
  start: Promise<HarnessSession>;
  send?: Promise<HarnessSendReceipt>;
  cancel?: Promise<RuntimeCancelReceipt>;
}

/** Called by RuntimeExecutionService, using its real preflight and Session validators. */
export function createHarnessExecutionScope(
  options: HarnessScopeOptions,
  preflight: (request: unknown) => RuntimeAdapterDescriptor,
  wrap: (request: RuntimeExecutionRequest, handle: RuntimeHandle) => RuntimeSession,
): HarnessExecutionScope {
  const { adapter, runtimeId, maxExecutions } = options;
  const capabilities = freeze(validateHarnessCapabilities(options.capabilities));
  if (!Number.isSafeInteger(maxExecutions) || maxExecutions < 1 || maxExecutions > 4096) {
    throw new RuntimeError('configuration', 'invalid_execution_scope_bound');
  }
  const admissions = new Map<string, Admission>();
  function lookup(value: unknown) {
    const request = freeze(validateRuntimeExecutionRequest(value));
    if (request.strategy.runtime !== runtimeId) throw failure('execution_identity_conflict');
    const key = stableStringify([request.projectId, request.invocationId]);
    const identity = stableStringify({ projectId: request.projectId, featureId: request.featureId, sessionId: request.sessionId,
      invocationId: request.invocationId, identity: request.identity, owner: request.owner, executionVersion: request.executionVersion });
    const input = stableStringify(request);
    const admission = admissions.get(key);
    if (admission && admission.identity !== identity) throw failure('execution_identity_conflict');
    if (admission && admission.input !== input) throw failure('execution_input_conflict');
    return { request, key, identity, input, admission };
  }
  function send(admission: Admission, args: readonly unknown[]): Promise<HarnessSendReceipt> {
    if (args.length) return Promise.reject(failure('initial_input_only'));
    if (admission.terminal) return Promise.reject(failure('execution_terminal'));
    if (admission.isCancelled) return Promise.reject(failure('execution_cancelled'));
    if (!admission.handle) return Promise.reject(failure('send_before_start'));
    if (!admission.send) {
      const handle = admission.handle;
      // Reserve the Promise before invoking external code, including synchronous reentry.
      admission.send = Promise.race([admission.cancelled, Promise.resolve().then(() => {
        if (admission.isCancelled) throw failure('execution_cancelled');
        if (admission.terminal) throw failure('execution_terminal');
        return handle.send();
      })])
        .then(validateHarnessSendReceipt, error => { throw adapterFailure(error, 'adapter_send_failed'); });
      void admission.send.catch(() => undefined);
    }
    return admission.send;
  }
  async function cancel(admission: Admission): Promise<RuntimeCancelReceipt> {
    // Wake local waits immediately. Acceptance here does not assert result or resource stop.
    if (admission.cancel) return admission.cancel;
    if (admission.terminal) return { accepted: false, reason: 'execution_terminal' };
    admission.abort();
    if (!admission.session) return admission.cancel = Promise.resolve({ accepted: true, reason: null });
    return admission.session.cancel();
  }
  async function launch(request: RuntimeExecutionRequest, admission: Admission, startedAt: number): Promise<HarnessSession> {
    try {
      if (admission.isCancelled) throw failure('execution_cancelled');
      const prepared = await adapter.prepare(request);
      if (admission.isCancelled) throw failure('execution_cancelled');
      if (stableStringify(validateRuntimeExecutionRequest(prepared.request)) !== admission.input) {
        throw failure('prepared_input_drift');
      }
      assertHarnessRequirements(request, prepared.capabilities);
      if (stableStringify(validateHarnessCapabilities(prepared.capabilities)) !== stableStringify(capabilities)) {
        throw failure('prepared_capabilities_drift');
      }
      const handle = controlHarness(request, validateHarnessHandle(await adapter.start(freeze(prepared))), startedAt, capabilities);
      admission.handle = handle;
      // Observe both outcomes even if cancellation wins the public start Promise.
      void Promise.resolve(handle.result).then(() => { admission.terminal = true; }, () => { admission.terminal = true; });
      if (admission.isCancelled) {
        void Promise.resolve().then(() => handle.cancel()).catch(() => undefined);
        void handle.stop();
        void handle.stopped.catch(() => undefined);
        throw failure('execution_cancelled');
      }
      const session = wrap(request, handle);
      let finalUsage: RuntimeUsageReport | null | undefined;
      void session.result.then(value => { finalUsage = value.usage; }, () => undefined);
      const result: HarnessSession = { ...session,
        get nativeSession() { return session.nativeSession; },
        async usage() {
          if (finalUsage !== undefined) return finalUsage === null ? null : freeze(validateRuntimeUsageReport(finalUsage));
          if (capabilities.usage !== 'supported') return null;
          try {
            const value = await handle.usage();
            if (finalUsage !== undefined) return finalUsage === null ? null : freeze(validateRuntimeUsageReport(finalUsage));
            return value === null ? null : freeze(validateRuntimeUsageReport(value));
          } catch (error) { throw adapterFailure(error, 'adapter_usage_failed'); }
        },
        send: (...args: unknown[]) => send(admission, args),
        cancel: () => cancelHandle(),
        stop: () => { admission.abort(); return handle.stop(); },
      };
      function cancelHandle(): Promise<RuntimeCancelReceipt> {
        if (admission.cancel) return admission.cancel;
        if (admission.terminal) return Promise.resolve({ accepted: false, reason: 'execution_terminal' });
        admission.abort();
        return admission.cancel = session.cancel();
      }
      admission.session = result;
      return result;
    } catch (error) {
      throw adapterFailure(error, 'adapter_start_failed');
    }
  }
  return {
    async start(value) {
      const found = lookup(value);
      if (found.admission) return found.admission.start;
      preflight(found.request);
      assertHarnessRequirements(found.request, capabilities);
      if (admissions.size >= maxExecutions) throw failure('execution_scope_full');
      let rejectCancellation!: (error: unknown) => void;
      const cancelled = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
      let resolveStart!: (session: HarnessSession) => void;
      let rejectStart!: (error: unknown) => void;
      const start = new Promise<HarnessSession>((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
      const admission: Admission = { identity: found.identity, input: found.input, cancelled, terminal: false, isCancelled: false,
        abort() { if (!admission.isCancelled) { admission.isCancelled = true; rejectCancellation(failure('execution_cancelled')); } },
        start,
      };
      void cancelled.catch(() => undefined);
      void start.catch(() => undefined);
      admissions.set(found.key, admission);
      const startedAt = Date.now();
      void harnessWithin(Promise.race([cancelled, Promise.resolve().then(() => launch(found.request, admission, startedAt))]),
        found.request.limits.timeoutMs, 'session_deadline').then(resolveStart, error => { admission.abort(); rejectStart(error); });
      return start;
    },
    async send(value) {
      const { admission } = lookup(value);
      if (!admission?.session) throw failure('send_before_start');
      return send(admission, []);
    },
    async cancel(value) {
      const { admission } = lookup(value);
      if (!admission) throw failure('send_before_start');
      return cancel(admission);
    },
  };
}
