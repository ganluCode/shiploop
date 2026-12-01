import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Unit seam only: assert which production composition is handed to startHost.
// No vendor capability, real Host process or authentication is simulated as live evidence.
const spies = vi.hoisted(() => ({ compose: vi.fn(), start: vi.fn() }));
vi.mock('../../../../packages/host/src/runtime/host-startup.ts', () => ({ startHost: spies.start }));
vi.mock('../../../../packages/host/src/runtime/production-harness-options.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../../../../packages/host/src/runtime/production-harness-options.ts')>();
  return { ...original, productionHarnessOptions: spies.compose.mockImplementation(original.productionHarnessOptions) };
});
import { runHostStartEntry } from '../../../../packages/host/src/runtime/start-entry.ts';
import { productionHarnessOptions } from '../../../../packages/host/src/runtime/production-harness-options.ts';
import type { ProductionHarnessInstallation } from '../../../../packages/host/src/runtime/production-harness-options.ts';
import { createStaticRuntimeRegistry, computeExecutionConfigurationDigest } from '../../../../packages/core/src/index.ts';
import type { HarnessCapabilities } from '../../../../packages/core/src/index.ts';
import { piRequest } from '../../../helpers/p04-1/pi-adapter-fixture.ts';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'f12-t001-')));
  spies.compose.mockClear(); spies.start.mockReset();
  spies.start.mockResolvedValue({ hostInstanceId: 'unit-host', listenAddress: '127.0.0.1', port: 1234,
    pid: 1234, dataRootIdentity: 'unit-root', startedAt: '2026-12-01T00:00:00Z', lifecycleState: 'ready' });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const io = () => ({ stdout: vi.fn(), stderr: vi.fn() });

it('uses unified production Harness composition on the default Host startup path', async () => {
  const outcome = await runHostStartEntry(['node', 'start.js', '--data-root', root], io());
  expect(outcome.exitCode).toBe(0);
  expect(spies.compose).toHaveBeenCalledExactlyOnceWith(root, undefined, undefined);
  const composed = await spies.compose.mock.results[0]!.value;
  expect(spies.start).toHaveBeenCalledExactlyOnceWith({ ...composed, dataRoot: root });
});

it('preserves explicit trusted command backend when taking the unified default path', async () => {
  const outcome = await runHostStartEntry(['node', 'start.js', '--data-root', root], io(),
    { startOptions: { commandProcessBackend: 'execa' } });
  expect(outcome.exitCode).toBe(0);
  expect(spies.compose).toHaveBeenCalledExactlyOnceWith(root, undefined, 'execa');
  expect(spies.start.mock.calls[0]![0].commandProcessBackend).toBe('execa');
});

it('never advertises Codex/Claude or invents runnable factories in an unconfigured empty data root', async () => {
  const options = await productionHarnessOptions(root);
  expect(options.capabilityCatalog?.resolve('codex')).toBeUndefined();
  expect(options.capabilityCatalog?.resolve('claude-cli')).toBeUndefined();
  expect(options.workRuntimeFactory).toBeUndefined();
  const native = await options.executionReadiness!({ projectId: 'project', strategies: [
    { taskId: 'task', preferred: true, strategy: { runtime: 'codex', provider: 'provider', model: 'model' } },
  ], sourceRoot: root, featureId: 'feature' });
  expect(native).toContainEqual({ stage: 'runtime', reason: 'production_harness_runtime_uninstalled', taskId: 'task' });
});

function installation() {
  const capabilities: HarnessCapabilities = { initialInput: 'supported', cancel: 'unverified', stop: 'unverified', usage: 'unverified',
    permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unverified', checkpoint: 'unsupported' } };
  const descriptor = (runtimeId: string, adapterVersion: string) => ({ schemaVersion: 1 as const, runtimeId,
    contractVersion: 2 as const, adapterVersion, providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] });
  const credentials = { inspect: vi.fn(), assertReady: vi.fn(async () => { throw Error('unit_credential_missing'); }) };
  const codexRequest = vi.fn(async () => { throw Error('unit_native_binding_missing'); });
  const claudeRequest = vi.fn(async () => { throw Error('unit_native_binding_missing'); });
  const nativeReadiness = vi.fn(async () => [{ stage: 'runtime' as const, reason: 'unit_native_not_ready' }]);
  const value: ProductionHarnessInstallation = { credentials, nativeReadiness,
    codex: { descriptor: descriptor('codex', '1.0.0'), capabilities, forRequest: codexRequest },
    claude: { descriptor: descriptor('claude-cli', '0.1.0'), capabilities, executable: '/unit/claude',
      probe: vi.fn(async () => ({ available: false })), eventIdentityPrefix: r => `claude.${r.invocationId}`, forRequest: claudeRequest } };
  return { value, credentials, codexRequest, claudeRequest, nativeReadiness };
}

it('passes trusted installation through the same startup composition instead of a second execution path', async () => {
  const i = installation();
  const outcome = await runHostStartEntry(['node', 'start.js', '--data-root', root], io(), { harnessInstallation: i.value });
  expect(outcome.exitCode).toBe(0);
  expect(spies.compose).toHaveBeenCalledExactlyOnceWith(root, i.value, undefined);
  const options = spies.start.mock.calls[0]![0];
  expect(options.capabilityCatalog.resolve('codex')).toBeDefined();
  expect(options.capabilityCatalog.resolve('claude-cli')).toBeDefined();
  expect(options.workRuntimeFactory).toBeTypeOf('function');
  expect(i.codexRequest).not.toHaveBeenCalled(); expect(i.claudeRequest).not.toHaveBeenCalled();
});

it.each(['codex', 'claude-cli'])('keeps %s behind frozen settings and credential gates before native preparation', async runtime => {
  const i = installation(), options = await productionHarnessOptions(root, i.value);
  const payload = { schemaVersion: 2 as const, harness: { runtime } };
  const snapshot = { payload, sources: {} };
  const context = { capabilityCatalog: options.capabilityCatalog!, workspaceRoots: {}, reader: () => undefined,
    commitCommandIdentity: vi.fn(), executionConfiguration: () => ({ ...snapshot, digest: computeExecutionConfigurationDigest(snapshot) }) };
  const assembly = options.workRuntimeFactory!(context);
  const registry = createStaticRuntimeRegistry(assembly.entries, options.capabilityCatalog!);
  expect(registry.resolve('unknown')).toBeUndefined();
  const request = piRequest({ strategy: { runtime, provider: 'provider', model: 'model', credentialRef: 'credential://unit/provider' } });
  await expect(registry.resolve(runtime)!.harness!.prepare(request)).rejects.toThrow('unit_credential_missing');
  expect(i.credentials.assertReady).toHaveBeenCalledExactlyOnceWith({ projectId: request.projectId,
    runtime, provider: 'provider', credentialRef: 'credential://unit/provider' });
  expect(i.codexRequest).not.toHaveBeenCalled(); expect(i.claudeRequest).not.toHaveBeenCalled();
});
