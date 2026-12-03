/** Explicit test/acceptance assembly. Production assembly never imports this entry. */
import { openCoreApplication, type CoreApplicationOptions, type WorkRuntimeFactory } from './composition.js';
import { createFakeRuntime, fakeRuntimeCorrelationToken, type FakeRuntimeOptions } from './fake-runtime.js';
import type { RuntimeAdapter, RuntimeExecutionRequest } from '../ports/runtime-execution.js';
import { createLegacyHarnessBridge } from '../application/legacy-harness-bridge.js';
import type { HarnessCapabilities } from '../ports/harness-runtime.js';
export { createFakeRuntimeGate } from './fake-runtime.js';
export type { FakeRuntimeOptions } from './fake-runtime.js';

export type FakeWorkOptions = Omit<FakeRuntimeOptions, 'workspaceRoots' | 'reader' | 'commitCommandIdentity'>;
export function createFakeWorkRuntimeFactory(options: FakeWorkOptions): WorkRuntimeFactory<RuntimeAdapter> {
  return context => {
    const requests = new Map<string, RuntimeExecutionRequest>();
    const fake = createFakeRuntime({ ...options, workspaceRoots: context.workspaceRoots, reader: context.reader,
      commitCommandIdentity: (identity, launch) => {
        const request = requests.get(launch.invocationId);
        if (!request) throw new TypeError('Unknown invocation');
        return context.commitCommandIdentity(identity, request);
      } });
    const adapter = { async start(request: RuntimeExecutionRequest) {
      requests.set(request.invocationId, request);
      try {
        const handle = await fake.adapter.start(request);
        void handle.stopped.then(() => requests.delete(request.invocationId), () => undefined);
        return handle;
      } catch (error) { requests.delete(request.invocationId); throw error; }
    } };
    const capabilities: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported',
      permissions: Object.fromEntries(fake.descriptor.permissionGrants.map(grant => [grant, 'supported' as const])),
      isolation: Object.fromEntries(fake.descriptor.isolationModes.map(mode => [mode, 'supported' as const])),
      recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
    return { entries: [{ descriptor: fake.descriptor, adapter, capabilities,
      bridge: createLegacyHarnessBridge({ source: adapter, capabilities }) }],
      eventIdentityPrefix: request => `evt.${fakeRuntimeCorrelationToken(request)}.` };

  };
}
export function openFakeCoreApplication(options: CoreApplicationOptions & { readonly fake: FakeWorkOptions }) {
  const { fake, ...core } = options;
  return openCoreApplication({ ...core, workRuntimeFactory: createFakeWorkRuntimeFactory(fake) });
}

export { createFakeHarness, FAKE_HARNESS_CAPABILITIES } from './fake-harness.js';
export type { FakeHarnessOptions } from './fake-harness.js';
export { createHarnessContractScope, checkHarnessContract } from './harness-contract-testing.js';
export type { HarnessContractFixture } from './harness-contract-testing.js';
