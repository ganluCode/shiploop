import { expect, it, vi } from 'vitest';
import * as piWorkRuntime from '../../../../packages/host/src/runtime/pi-work-runtime.ts';
import type { RuntimeAdapter, RuntimeExecutionRequest, RuntimeHandle } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { HarnessCapabilities } from '../../../../packages/core/src/ports/harness-runtime.ts';

it('exports an explicit Pi v1 to Harness bridge from the trusted runtime assembly', () => {
  expect(Reflect.get(piWorkRuntime, 'createPiHarnessBridge')).toBeTypeOf('function');
});

const capabilities: HarnessCapabilities = {
  initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported',
  permissions: { 'fs.read': 'supported' }, isolation: { trusted_project: 'supported' },
  recovery: { conversation: 'unsupported', checkpoint: 'unsupported' },
};

const request = { schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1',
  executionVersion: 1, owner: { principalId: 'owner-1', hostInstanceId: 'host-1' },
  identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' },
  invocationId: 'invocation-1', strategy: { runtime: 'pi', provider: 'provider-1', model: 'model-1', credentialRef: 'credential://pi/provider-1' },
  prompt: { projectId: 'project-1', artifactId: 'prompt-1', kind: 'execution-input', purpose: 'prompt', version: 1, contentHash: 'a'.repeat(64), sizeBytes: 0, locator: 'execution-inputs/prompt', mediaType: 'text/plain', origin: { kind: 'artifact' } },
  inputManifest: { projectId: 'project-1', artifactId: 'manifest-1', kind: 'execution-input', purpose: 'manifest', version: 1, contentHash: 'b'.repeat(64), sizeBytes: 0, locator: 'execution-inputs/manifest', mediaType: 'application/json', origin: { kind: 'artifact' } },
  cwd: { root: 'workspace-1', relativePath: '.' }, permissions: { grants: ['fs.read'], isolation: 'trusted_project' },
  limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1024 }, recovery: { mode: 'new' },
} as RuntimeExecutionRequest;

function legacyHandle(): RuntimeHandle {
  const result = Promise.resolve({ schemaVersion: 1, terminal: 'completed' as const, reason: null,
    exitCode: 0, signal: null, durationMs: 1, usage: { basis: 'reported' as const, inputTokens: 1, outputTokens: 2, costUsdMicros: null }, lastEventSequence: 0 });
  const stopped = Promise.resolve({ schemaVersion: 1, confirmed: false, checkedAtUtc: new Date().toISOString(), detail: 'unknown' });
  return { events: (async function* () {})(), result, stopped, cancel: vi.fn(async () => ({ accepted: true, reason: null })) };
}

it('starts the legacy Pi runner exactly once on the first send and maps its handle', async () => {
  const handle = legacyHandle();
  const start = vi.fn(async () => handle);
  const source: RuntimeAdapter = { start };
  const bridge = piWorkRuntime.createPiHarnessBridge({ source, capabilities });
  expect(bridge.sourceContractVersion).toBe(1);
  expect(bridge.targetContractVersion).toBe(2);
  const prepared = await bridge.adapter.prepare(request);
  const harness = await bridge.adapter.start(prepared);
  expect(start).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([harness.send(), harness.send()]);
  expect(first).toEqual({ accepted: true, reason: null });
  expect(second).toEqual(first);
  expect(start).toHaveBeenCalledTimes(1);
  expect(await harness.result).toMatchObject({ terminal: 'completed', usage: { inputTokens: 1 } });
  expect(await harness.usage()).toMatchObject({ outputTokens: 2 });
  expect(await harness.stop()).toMatchObject({ confirmed: false, detail: 'unknown' });
  expect(await harness.cancel()).toEqual({ accepted: true, reason: null });
});

it('rejects an unsupported initial input mode with a stable reason', async () => {
  const source: RuntimeAdapter = { start: vi.fn() };
  const bridge = piWorkRuntime.createPiHarnessBridge({ source, capabilities: { ...capabilities, initialInput: 'unsupported' } });
  await expect(bridge.adapter.prepare(request)).rejects.toMatchObject({ kind: 'configuration', reason: 'required_capability_unavailable' });
});
