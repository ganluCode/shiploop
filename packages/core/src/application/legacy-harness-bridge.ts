/** Explicit trusted v1 bridge. Initial input is delivered only by the first send. */
import { RuntimeError, validateRuntimeExecutionRequest } from '../ports/runtime-execution.js';
import type { RuntimeAdapter, RuntimeCancelReceipt, RuntimeEvent, RuntimeExecutionRequest, RuntimeExecutionResult, RuntimeHandle, RuntimeStopEvidence, RuntimeUsageReport } from '../ports/runtime-execution.js';
import { assertHarnessRequirements, validateHarnessCapabilities, HARNESS_CONTRACT_VERSION } from '../ports/harness-runtime.js';
import type { HarnessCapabilities, HarnessHandle, HarnessPreparedExecution, HarnessV1Bridge } from '../ports/harness-runtime.js';
import { RUNTIME_ADAPTER_CONTRACT_VERSION } from '../ports/runtime-registry.js';

export interface LegacyHarnessBridgeOptions {
  /** The already trusted legacy Runtime adapter. No route discovery occurs here. */
  readonly source: RuntimeAdapter;
  readonly capabilities: HarnessCapabilities;
  /** Trusted compatibility reason for pre-start control observations. */
  readonly notStartedReason?: string;
}

/**
 * Explicitly adapts the legacy Runtime port to the versioned Harness port.
 * The legacy adapter owns initial prompt delivery in start(), so this bridge
 * delays that call until the first Harness send and memoizes its outcome.
 */
export function createLegacyHarnessBridge(options: LegacyHarnessBridgeOptions): HarnessV1Bridge {
  const capabilities = validateHarnessCapabilities(options.capabilities);
  const notStartedReason = options.notStartedReason ?? 'legacy_harness_not_started';
  if (typeof options.source?.start !== 'function') {
    throw new RuntimeError('configuration', 'harness_method_missing');
  }
  const startSource = options.source.start.bind(options.source);
  const adapter = {
    async prepare(value: RuntimeExecutionRequest): Promise<HarnessPreparedExecution> {
      const request = validateRuntimeExecutionRequest(value);
      assertHarnessRequirements(request, capabilities);
      return Object.freeze({ request: structuredClone(request), capabilities });
    },
    async start(prepared: HarnessPreparedExecution): Promise<HarnessHandle> {
      const request = validateRuntimeExecutionRequest(prepared.request);
      assertHarnessRequirements(request, prepared.capabilities);
      let legacy: RuntimeHandle | undefined;
      let startPromise: Promise<RuntimeHandle> | undefined;
      const startLegacy = (): Promise<RuntimeHandle> => {
        startPromise ??= Promise.resolve().then(() => startSource(request)).then(handle => {
          legacy = handle;
          return handle;
        });
        return startPromise;
      };
      let delivery: Promise<RuntimeHandle> | undefined;
      let resolveDelivery!: (handle: RuntimeHandle) => void;
      let rejectDelivery!: (error: unknown) => void;
      const deliveryGate = new Promise<RuntimeHandle>((resolve, reject) => { resolveDelivery = resolve; rejectDelivery = reject; });
      const activate = (): Promise<RuntimeHandle> => {
        delivery ??= startLegacy();
        delivery.then(resolveDelivery, rejectDelivery);
        return delivery;
      };
      const send = async () => {
        await activate();
        return { accepted: true, reason: null } as const;
      };
      const notStartedStop = (): RuntimeStopEvidence => ({
        schemaVersion: 1, confirmed: false, checkedAtUtc: new Date().toISOString(), detail: notStartedReason,
      });
      const events: AsyncIterable<RuntimeEvent> = (async function* () {
        const handle = await deliveryGate;
        for await (const event of handle.events) yield event as RuntimeEvent;
      })();
      const result = deliveryGate.then(handle => handle.result as Promise<RuntimeExecutionResult>);
      const stopped = deliveryGate.then(handle => handle.stopped as Promise<RuntimeStopEvidence>);
      return {
        send,
        cancel: async () => {
          if (delivery === undefined) return { accepted: false, reason: notStartedReason };
          const handle = await delivery;
          return handle.cancel() as Promise<RuntimeCancelReceipt>;
        },
        stop: async () => {
          if (delivery === undefined) return notStartedStop();
          const handle = await delivery;
          return await handle.stopped as RuntimeStopEvidence;
        },
        result,
        usage: async (): Promise<Readonly<RuntimeUsageReport> | null> => (await result).usage,
        events,
        stopped,
        get nativeSession() { return legacy?.nativeSession; },
        recoveryRecording: deliveryGate.then(handle => handle.recoveryRecording ?? null),
      };
    },
  } satisfies { prepare(request: RuntimeExecutionRequest): Promise<HarnessPreparedExecution>; start(prepared: HarnessPreparedExecution): Promise<HarnessHandle> };
  return {
    sourceContractVersion: RUNTIME_ADAPTER_CONTRACT_VERSION,
    targetContractVersion: HARNESS_CONTRACT_VERSION,
    initialInputDelivery: 'legacy_start_on_first_send',
    source: options.source,
    adapter,
  };
}

