import { expect, it, vi } from 'vitest';
import { createStaticRuntimeRegistry } from '../../../../packages/core/src/ports/runtime-registry.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { createRuntimeExecutionService } from '../../../../packages/core/src/application/runtime-execution.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { createFakeHarness } from '../../../../packages/core/src/adapters/fake-harness.ts';
import { createPiHarnessBridge, createPiWorkRuntimeFactory } from '../../../../packages/host/src/runtime/pi-work-runtime.ts';
import { createFakeWorkRuntimeFactory, createFakeRuntimeGate } from '../../../../packages/core/src/adapters/testing.ts';
import type { WorkRuntimeContext, WorkRuntimeFactory } from '../../../../packages/core/src/adapters/work-execution.ts';

// These factories throw if a public import eagerly evaluates a vendor SDK.
vi.mock('@earendil-works/pi-ai', () => { throw new Error('SDK intentionally unavailable'); });
vi.mock('@earendil-works/pi-coding-agent', () => { throw new Error('SDK intentionally unavailable'); });
vi.mock('@earendil-works/pi-agent-core', () => { throw new Error('SDK intentionally unavailable'); });

const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: purpose, kind: 'execution-input', purpose, version: 1,
  contentHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', sizeBytes: 0, locator: `execution-inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' } });
const request = validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1,
  owner: { principalId: 'owner-1', hostInstanceId: 'host-1' }, identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' },
  invocationId: 'invocation-1', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
  cwd: { root: 'workspace', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' },
  limits: { timeoutMs: 1000, maxEvents: 100, maxOutputBytes: 10000 }, recovery: { mode: 'new' } });
const providers = [{ providerId: 'provider', models: ['model'] }];
const descriptor = { schemaVersion: 1 as const, runtimeId: 'fake', contractVersion: 2 as const, adapterVersion: 'test-1', providers,
  permissionGrants: [], isolationModes: ['trusted_project'] };
const configuration = createStaticRuntimeCapabilityCatalog([{ ...descriptor }]);
function fixture() {
  return createFakeHarness({ script: { schemaVersion: 1, steps: [{ op: 'message', role: 'assistant', text: 'done' }] },
    resolve: async request => ({ request, cwd: '/virtual', prompt: '', inputManifest: '', environment: {} }) });
}

it('registers a trusted v2 adapter and executes prepare/start/send through the public service', async () => {
  const fake = fixture(); const calls: string[] = [];
  const adapter = { prepare: vi.fn(async (input: typeof request) => { calls.push('prepare'); return fake.adapter.prepare(input); }),
    start: vi.fn(async (prepared: Awaited<ReturnType<typeof fake.adapter.prepare>>) => {
      calls.push('start'); const handle = await fake.adapter.start(prepared);
      return { ...handle, send: async () => { calls.push('send'); return handle.send(); } };
    }) };
  const registry = createStaticRuntimeRegistry([{ descriptor, adapter, capabilities: fake.capabilities }], configuration);
  const service = createRuntimeExecutionService({ configuration, registry });
  expect(service.prepare(request)).toEqual(descriptor); expect(calls).toEqual([]);
  const session = await service.start(request);
  const events = (async () => { const values = []; for await (const event of session.events) values.push(event); return values; })();
  expect((await session.result).terminal).toBe('completed');
  expect(await events).toHaveLength(1); expect((await session.stopped).confirmed).toBe(true);
  expect(calls).toEqual(['prepare', 'start', 'send']);
  expect(session.invocationId).toBe(request.invocationId);
});

it('keeps registration failures closed without calling injected code', () => {
  const fake = fixture(); const entry = { descriptor, adapter: fake.adapter, capabilities: fake.capabilities };
  expect(() => createStaticRuntimeRegistry([entry, entry], configuration)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'duplicate_runtime_id' }) }));
  for (const contractVersion of [0, 3, 99]) expect(() => createStaticRuntimeRegistry([{ ...entry, descriptor: { ...descriptor, contractVersion } }], configuration)).toThrow();
  expect(() => createStaticRuntimeRegistry([{ ...entry, adapter: './plugin.ts' }], configuration)).toThrow();
  expect(() => createStaticRuntimeRegistry([{ ...entry, descriptor: { ...descriptor, providers: [{ providerId: 'other' }] } }], configuration)).toThrow();
  expect(() => createStaticRuntimeRegistry([{ ...entry, descriptor: { ...descriptor, runtimeId: 'unknown' } }], configuration)).toThrow();
});

it('consumes an explicit legacy bridge and invokes the legacy start only after prepare/start/send', async () => {
  const fake = fixture(); const source = { start: vi.fn(async () => {
    const handle = await fake.adapter.start(await fake.adapter.prepare(request)); await handle.send();
    return { ...handle, nativeSession: { runtimeId: 'fake', providerSessionId: 'native-1', sessionFile: null } };
  }) };
  const legacyStart = source.start;
  const bridge = createPiHarnessBridge({ source, capabilities: fake.capabilities });
  source.start = vi.fn(async () => { throw new Error('replacement must not run'); });
  const legacyDescriptor = { ...descriptor, contractVersion: 1 as const };
  const catalog = createStaticRuntimeCapabilityCatalog([{ ...legacyDescriptor }]);
  const registry = createStaticRuntimeRegistry([{ descriptor: legacyDescriptor, adapter: source, bridge, capabilities: fake.capabilities }], catalog);
  const session = await createRuntimeExecutionService({ configuration: catalog, registry }).start(request);
  expect(await session.result).toMatchObject({ terminal: 'completed' }); expect(legacyStart).toHaveBeenCalledTimes(1);
  expect(session.nativeSession).toMatchObject({ providerSessionId: 'native-1' });
  expect(await session.recoveryRecording).toBeNull();
  for await (const _event of session.events) { /* drain independently */ }
  expect((await session.stopped).confirmed).toBe(true);
});

it('loads Core public and generic Host assembly with SDK imports unavailable', async () => {
  const core = await import('../../../../packages/core/src/index.ts');
  const host = await import('../../../../packages/host/src/runtime/index.ts');
  expect(core.createRuntimeExecutionService).toBeTypeOf('function');
  expect(host.startHost).toBeTypeOf('function');
});

function context(catalog = configuration): WorkRuntimeContext {
  return { capabilityCatalog: catalog, workspaceRoots: { workspace: process.cwd() }, reader: () => undefined,
    commitCommandIdentity: vi.fn(async () => ({ launchId: 'launch-1' })) };
}

it('uses the actual Fake and Pi Work factory registration items with explicit bridges', () => {
  const fake = createFakeWorkRuntimeFactory({ providers, script: { schemaVersion: 1, steps: [] } })(context());
  expect(fake.entries[0].bridge?.initialInputDelivery).toBe('legacy_start_on_first_send');
  const fakeCatalog = createStaticRuntimeCapabilityCatalog([{ ...fake.entries[0].descriptor }]);
  expect(createStaticRuntimeRegistry(fake.entries, fakeCatalog).resolve('fake')?.harness).toBeDefined();
  const catalog = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'pi', providers, contractVersion: 1,
    permissionGrants: [], isolationModes: ['trusted_project'] }]);
  const processStart = vi.fn();
  const pi = createPiWorkRuntimeFactory({ providers, permissionGrants: [], isolationModes: ['trusted_project'],
    argv: ['injected-runner'], cwd: '/virtual', environment: {}, process: { start: processStart } })(context(catalog));
  const registry = createStaticRuntimeRegistry(pi.entries, catalog);
  expect(registry.resolve('pi')?.harness).toBeDefined();
  expect(registry.resolve('codex')).toBeUndefined(); expect(registry.resolve('claude')).toBeUndefined();
  expect(processStart).not.toHaveBeenCalled();
});

it.each(['codex', 'claude'])('accepts %s only as a trusted injected Work adapter', async runtimeId => {
  const fake = fixture(); const d = { ...descriptor, runtimeId };
  const catalog = createStaticRuntimeCapabilityCatalog([d]);
  const factory: WorkRuntimeFactory = () => ({ entries: [{ descriptor: d, adapter: fake.adapter, capabilities: fake.capabilities }],
    eventIdentityPrefix: () => 'injected.' });
  const assembly = factory(context(catalog));
  const service = createRuntimeExecutionService({ configuration: catalog, registry: createStaticRuntimeRegistry(assembly.entries, catalog) });
  const session = await service.start({ ...request, strategy: { ...request.strategy, runtime: runtimeId } });
  expect((await session.result).terminal).toBe('completed');
  for await (const _ of session.events) { /* drain */ }
  await session.stopped;
});

it('rejects unknown routes, incompatible providers/models and missing permission support before prepare', async () => {
  const fake = fixture(); const prepare = vi.spyOn(fake.adapter, 'prepare');
  const service = createRuntimeExecutionService({ configuration,
    registry: createStaticRuntimeRegistry([{ descriptor, adapter: fake.adapter, capabilities: fake.capabilities }], configuration) });
  for (const strategy of [{ ...request.strategy, runtime: 'unknown' }, { ...request.strategy, provider: 'other' }, { ...request.strategy, model: 'other' }]) {
    await expect(service.start({ ...request, strategy })).rejects.toThrow();
  }
  await expect(service.start({ ...request, permissions: { ...request.permissions, grants: ['fs.write'] } })).rejects.toThrow();
  expect(prepare).not.toHaveBeenCalled();
  expect(() => createStaticRuntimeRegistry([{ descriptor, adapter: fake.adapter,
    capabilities: { ...fake.capabilities, isolation: {} } }], configuration)).toThrow();
  expect(() => createStaticRuntimeRegistry([{ descriptor, adapter: { start: vi.fn() }, capabilities: fake.capabilities }], configuration)).toThrow();
  expect(() => createStaticRuntimeRegistry([{ descriptor: { ...descriptor, contractVersion: 1 }, adapter: { start: vi.fn() },
    capabilities: fake.capabilities }], createStaticRuntimeCapabilityCatalog([{ ...descriptor, contractVersion: 1 }]))).toThrow();
});

it('snapshots registered metadata and method identities against caller replacement', async () => {
  const fake = fixture(); const mutable = structuredClone(descriptor);
  const registry = createStaticRuntimeRegistry([{ descriptor: mutable, adapter: fake.adapter, capabilities: fake.capabilities }], configuration);
  mutable.providers[0].models.push('replacement');
  fake.adapter.prepare = vi.fn(async () => { throw new Error('replacement must not run'); });
  const service = createRuntimeExecutionService({ configuration, registry });
  const session = await service.start(request);
  expect((await session.result).terminal).toBe('completed');
  expect(registry.resolve('fake')?.descriptor.providers[0].models).toEqual(['model']);
  expect(Object.isFrozen(registry.resolve('fake')?.descriptor.providers)).toBe(true);
  for await (const _ of session.events) { /* drain */ } await session.stopped;
});

it('returns a session while send waits for event consumption and preserves usage/unknown stop', async () => {
  const consumed = createFakeRuntimeGate(); const resultGate = createFakeRuntimeGate();
  const fake = createFakeHarness({ script: { schemaVersion: 1,
    steps: [{ op: 'usage', inputTokens: 7, outputTokens: 3, costUsdMicros: null }],
    lifecycle: { result: { gate: 'result' }, stopped: { unconfirmed: true } } }, gates: { result: resultGate },
    resolve: async request => ({ request, cwd: '/virtual', prompt: '', inputManifest: '', environment: {} }) });
  const adapter = { prepare: fake.adapter.prepare, async start(prepared: Awaited<ReturnType<typeof fake.adapter.prepare>>) {
    const handle = await fake.adapter.start(prepared);
    return { ...handle, async send() { const receipt = await handle.send(); await consumed.wait(); return receipt; } };
  } };
  const session = await createRuntimeExecutionService({ configuration,
    registry: createStaticRuntimeRegistry([{ descriptor, adapter, capabilities: fake.capabilities }], configuration) }).start(request);
  try {
    const values = []; for await (const event of session.events) { values.push(event); consumed.release(); }
    expect(values).toHaveLength(1);
    expect(await session.usage?.()).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    expect((await session.stopped).confirmed).toBe(false);
  } finally { consumed.release(); resultGate.release(); }
  expect((await session.result).usage).toBeNull();
});
