/** Trusted static Work assembly. Executable/environment are code dependencies, never project settings. */
import { createStaticRuntimeRegistry, RuntimeError, assertHarnessRequirements, validateHarnessCapabilities,
  validateRuntimeExecutionRequest, RUNTIME_ADAPTER_CONTRACT_VERSION, HARNESS_CONTRACT_VERSION,
} from 'shiploop-core';
import type { HarnessCapabilities, HarnessHandle, HarnessPreparedExecution, HarnessV1Bridge } from 'shiploop-core';
import type { RuntimeAdapter, RuntimeCancelReceipt, RuntimeEvent, RuntimeExecutionRequest, RuntimeExecutionResult, RuntimeHandle,
  RuntimeStopEvidence, RuntimeUsageReport } from 'shiploop-core';
import type { WorkInferencePreflightAssembly } from 'shiploop-core';
import type { WorkRuntimeFactory, WorkFailureRoutingAssembly } from 'shiploop-core/assembly';
import {
  assertPiStartupCompatible, createPiRuntimeDescriptor, piRuntimeEventPrefix, PI_RUNTIME_ID,
} from './pi-adapter.js';
import type { PiRuntimeAdapterOptions, PiTrustedAssembly } from './pi-adapter.js';
import { createPiRunnerAdapter } from './pi-runner-adapter.js';
import type { PiRunnerAdapterOptions } from './pi-runner-adapter.js';

export type PiWorkRuntimeOptions = Pick<PiRuntimeAdapterOptions, 'providers' | 'permissionGrants' | 'isolationModes'>
  & Omit<PiRunnerAdapterOptions, 'confirm'>
  & { readonly prepareAccess?: PiTrustedAssembly['prepareAccess'];
    readonly inferencePreflight?: WorkInferencePreflightAssembly;
    readonly failureRouting?: WorkFailureRoutingAssembly };

export interface PiHarnessBridgeOptions {
  /** The already trusted, legacy Pi Runtime adapter. No route discovery occurs here. */
  readonly source: RuntimeAdapter;
  readonly capabilities: HarnessCapabilities;
}

/**
 * Explicitly adapts the legacy Pi Runtime port to the versioned Harness port.
 * The legacy adapter owns initial prompt delivery in start(), so this bridge
 * delays that call until the first Harness send and memoizes its outcome.
 */
export function createPiHarnessBridge(options: PiHarnessBridgeOptions): HarnessV1Bridge {
  const capabilities = validateHarnessCapabilities(options.capabilities);
  if (typeof options.source?.start !== 'function') {
    throw new RuntimeError('configuration', 'harness_method_missing');
  }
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
        startPromise ??= Promise.resolve().then(() => options.source.start(request)).then(handle => {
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
        schemaVersion: 1, confirmed: false, checkedAtUtc: new Date().toISOString(), detail: 'pi_harness_not_started',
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
          if (delivery === undefined) return { accepted: false, reason: 'pi_harness_not_started' };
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
        get recoveryRecording() { return legacy?.recoveryRecording; },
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

export function createPiWorkRuntimeFactory(options: PiWorkRuntimeOptions): WorkRuntimeFactory {
  // Snapshot mutable caller arrays before the application becomes active.
  const descriptor = createPiRuntimeDescriptor(options);
  const argv = [...options.argv], environment = { ...options.environment };
  return context => {
    const capability = context.capabilityCatalog.resolve(PI_RUNTIME_ID);
    if (capability !== undefined && (capability.contractVersion === undefined
      || capability.permissionGrants === undefined || capability.isolationModes === undefined)) {
      throw new RuntimeError('configuration', 'pi_capability_declarations_required');
    }
    const runner = createPiRunnerAdapter({ ...options, argv, environment, confirm: context.commitCommandIdentity });
    const entries = [{ descriptor, adapter: { async start(request: Parameters<typeof runner.start>[0]) {
      if (request.strategy.runtime !== PI_RUNTIME_ID) throw new RuntimeError('configuration', 'descriptor_runtime_mismatch');
      assertPiStartupCompatible(request, descriptor);
      if (request.permissions.grants.some(grant => !descriptor.permissionGrants.includes(grant))) {
        throw new RuntimeError('permission', 'grant_not_enforceable');
      }
      return runner.start(request);
    } } }];
    // Same registry contract as Core, including unknown IDs and complete catalog agreement.
    createStaticRuntimeRegistry(entries, context.capabilityCatalog);
    return {
      entries,
      eventIdentityPrefix: piRuntimeEventPrefix,
      inferencePreflight: options.inferencePreflight,
      failureRouting: options.failureRouting,
      ...(options.prepareAccess === undefined ? {} : {
        prepareRequest: async (request: Parameters<typeof runner.start>[0]) => {
          const prepared = await options.prepareAccess!(request);
          return { ...request, workAccess: prepared.snapshot };
        },
      }),
    };
  };
}
