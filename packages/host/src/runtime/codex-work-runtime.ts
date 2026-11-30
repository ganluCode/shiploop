import { createStaticRuntimeRegistry, RuntimeError } from 'shiploop-core';
import type { HarnessAdapter, HarnessCapabilities, RuntimeAdapterDescriptor, RuntimeExecutionRequest, HarnessPreparedExecution } from 'shiploop-core';
import type { WorkRuntimeFactory } from 'shiploop-core/assembly';
import { createCodexAdapter } from './codex-adapter.js';
import type { CodexAdapterOptions } from './codex-adapter.js';
import type { CodexPreparationOptions } from './codex-preparation.js';

/** Trusted Codex registration assembled by Host code; no config discovery or SDK import. */
export interface CodexTrustedRegistration extends Omit<CodexAdapterOptions, 'preparation'> {
  readonly probe: CodexPreparationOptions['probe'];
  readonly preparation?: CodexPreparationOptions | ((request: RuntimeExecutionRequest) => CodexPreparationOptions);
}

export interface CodexWorkRuntimeFactoryOptions {
  readonly descriptor: RuntimeAdapterDescriptor;
  readonly capabilities: HarnessCapabilities;
  /** Host closure binds P09-7 input and P09-8 security/process services for one request. */
  readonly forRequest: (request: RuntimeExecutionRequest) => Promise<CodexTrustedRegistration>;
}

function reject(reason: string): never {
  throw new RuntimeError('configuration', reason);
}

/**
 * Opt-in static Codex assembly. Core still owns the RuntimeRegistry, Recorder,
 * settlement, resource leases and recovery decisions; this factory only binds
 * the existing Codex adapter to those trusted Host entry points.
 */
export function createCodexWorkRuntimeFactory(options: CodexWorkRuntimeFactoryOptions): WorkRuntimeFactory {
  if (!options || options.descriptor?.runtimeId !== 'codex' || options.descriptor.contractVersion !== 2
    || typeof options.forRequest !== 'function') reject('codex_factory_invalid');
  const descriptor = structuredClone(options.descriptor);
  const capabilities = structuredClone(options.capabilities);
  return context => {
    const byInvocation = new Map<string, HarnessAdapter>();
    const byPrepared = new WeakMap<HarnessPreparedExecution, HarnessAdapter>();
    const assembly = {
      async prepare(request: RuntimeExecutionRequest) {
        let adapter = byInvocation.get(request.invocationId);
        if (!adapter) {
          const registration = await options.forRequest(request);
          const preparation = typeof registration.preparation === 'function'
            ? registration.preparation
            : (value: RuntimeExecutionRequest) => registration.preparation === undefined
              ? { ...registration, workspace: { ...registration.workspace, request: value } }
              : { ...registration.preparation, workspace: { ...registration.preparation.workspace, request: value } };
          adapter = createCodexAdapter({ ...registration, preparation });
          byInvocation.set(request.invocationId, adapter);
        }
        const prepared = await adapter.prepare(request);
        byPrepared.set(prepared, adapter);
        return prepared;
      },
      async start(prepared: HarnessPreparedExecution) {
        const adapter = byPrepared.get(prepared);
        if (!adapter) reject('preparation_handle_invalid');
        return adapter.start(prepared);
      },
    } satisfies HarnessAdapter;
    const actual = { descriptor, capabilities, adapter: assembly };
    createStaticRuntimeRegistry([actual], context.capabilityCatalog);
    return { entries: [actual], eventIdentityPrefix: request => `codex.${request.invocationId}` };
  };
}
