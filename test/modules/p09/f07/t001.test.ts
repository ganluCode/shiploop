import { describe, expect, expectTypeOf, it } from 'vitest';
import * as core from '../../../../packages/core/src/index.ts';
import type {
  HarnessAdapter, HarnessHandle, HarnessPreparedExecution, HarnessCapabilities,
  RuntimeExecutionRequest, RuntimeExecutionResult, RuntimeHandle,
} from '../../../../packages/core/src/index.ts';

function request(): RuntimeExecutionRequest {
  const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`,
    kind: 'execution-input', purpose, version: 1, contentHash: 'a'.repeat(64), sizeBytes: 10,
    locator: `execution-inputs/${purpose}`, mediaType: 'application/json', origin: { kind: 'artifact' as const } });
  return {
    schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1',
    executionVersion: 1, owner: { principalId: 'owner-1', hostInstanceId: 'host-1' },
    identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' },
    invocationId: 'invocation-1', strategy: { runtime: 'fake', provider: 'provider', model: 'model' },
    prompt: ref('prompt'), inputManifest: ref('manifest'), cwd: { root: 'workspace', relativePath: '.' },
    permissions: { grants: ['fs.read'], isolation: 'trusted_project' },
    limits: { timeoutMs: 60_000, maxEvents: 100, maxOutputBytes: 1024 }, recovery: { mode: 'new' },
  };
}
function capabilities(): HarnessCapabilities {
  return {
    initialInput: 'supported', cancel: 'supported', stop: 'unverified', usage: 'unsupported',
    permissions: { 'fs.read': 'supported' }, isolation: { trusted_project: 'supported' },
    recovery: { conversation: 'unverified', checkpoint: 'unsupported' },
  };
}
const result: RuntimeExecutionResult = { schemaVersion: 1, terminal: 'completed', reason: null,
  exitCode: 0, signal: null, durationMs: null, usage: null, lastEventSequence: null };
const stopped = { schemaVersion: 1 as const, confirmed: false, checkedAtUtc: '2026-01-01T00:00:00.000Z', detail: null };
function legacyHandle(): RuntimeHandle {
  return { events: (async function* () {})(), result: Promise.resolve(result),
    stopped: Promise.resolve(stopped), cancel: async () => ({ accepted: true, reason: null }) };
}
const error = (kind: string, reason: string) => expect.objectContaining({ kind, reason });

describe('F-001 public Harness contract, schemas and lifecycle (pure checks only)', () => {
  it('exports independent contract versions while retaining every v1 data schema', () => {
    expect(core.HARNESS_CONTRACT_VERSION).toBe(2);
    expect(core.RUNTIME_ADAPTER_CONTRACT_VERSION).toBe(1);
    expect(core.HARNESS_VERSION_MAPPING).toEqual({ harnessContractVersion: 2, legacyAdapterContractVersion: 1,
      requestSchemaVersion: 1, eventSchemaVersion: 1, resultSchemaVersion: 1, stopEvidenceSchemaVersion: 1 });
    expect(core.validateRuntimeExecutionRequest(request())).toEqual(request());
    expect(core.validateRuntimeExecutionResult(result).usage).toBeNull();
    expect(core.validateRuntimeStopEvidence(stopped).confirmed).toBe(false);
  });

  it('types adapter prepare/start separately from execution send/cancel/stop/result/usage/events', () => {
    expectTypeOf<HarnessAdapter['prepare']>().parameter(0).toEqualTypeOf<RuntimeExecutionRequest>();
    expectTypeOf<HarnessAdapter['start']>().parameter(0).toEqualTypeOf<HarnessPreparedExecution>();
    expectTypeOf<HarnessHandle['send']>().parameters.toEqualTypeOf<[]>();
    expectTypeOf<HarnessHandle['usage']>().returns.resolves.toEqualTypeOf<Readonly<core.RuntimeUsageReport> | null>();
    expectTypeOf<HarnessHandle['result']>().resolves.toEqualTypeOf<RuntimeExecutionResult>();
    expectTypeOf<HarnessHandle['events']>().toEqualTypeOf<AsyncIterable<core.RuntimeEvent>>();
    expect(core.validateHarnessSendReceipt({ accepted: true, reason: null })).toEqual({ accepted: true, reason: null });
    expect(() => core.validateHarnessSendReceipt({ accepted: 'yes', reason: null }))
      .toThrowError(error('protocol', 'invalid_accepted'));
  });

  it('validates three-state capabilities and rejects unknown or malformed declarations', () => {
    expect(core.validateHarnessCapabilities(capabilities())).toEqual(capabilities());
    for (const status of ['supported', 'unsupported', 'unverified'] as const) {
      expect(core.validateHarnessCapabilities({ ...capabilities(), usage: status }).usage).toBe(status);
    }
    for (const bad of [{ ...capabilities(), usage: true }, { ...capabilities(), extra: 'supported' },
      { ...capabilities(), recovery: { conversation: 'verified', checkpoint: 'unsupported' } },
      { ...capabilities(), cancel: undefined }]) {
      expect(() => core.validateHarnessCapabilities(bad)).toThrowError(error('configuration', 'invalid_harness_capabilities'));
    }
  });

  it('fails closed for unverified/unsupported required permissions, isolation, and initial send', () => {
    expect(() => core.assertHarnessRequirements(request(), capabilities())).not.toThrow();
    for (const status of ['unsupported', 'unverified'] as const) {
      expect(() => core.assertHarnessRequirements(request(), { ...capabilities(), initialInput: status }))
        .toThrowError(error('configuration', 'required_capability_unavailable'));
      expect(() => core.assertHarnessRequirements(request(), { ...capabilities(), permissions: { 'fs.read': status } }))
        .toThrowError(error('permission', 'required_permission_unavailable'));
      expect(() => core.assertHarnessRequirements(request(), { ...capabilities(), isolation: { trusted_project: status } }))
        .toThrowError(error('permission', 'required_isolation_unavailable'));
    }
    expect(() => core.assertHarnessRequirements(request(), { ...capabilities(), permissions: {} }))
      .toThrowError(error('permission', 'required_permission_unavailable'));
  });

  it('preserves Core recovery policy; auto with no source is not upgraded to required', () => {
    const auto = { ...request(), recovery: { mode: 'auto' as const, kind: 'conversation' as const } };
    expect(() => core.assertHarnessRequirements(auto, capabilities())).not.toThrow();
    const source = { schemaVersion: 1 as const, purpose: 'work' as const, kind: 'conversation' as const,
      sourceProjectId: 'project-1', sourceSessionId: 'session-old', sourceTaskId: 'task-1', sourceAttemptId: 'attempt-old',
      runtime: 'fake', provider: 'provider', model: 'model', providerSessionId: 'native-old',
      nativeArchiveRef: 'artifact-native', nativeFormat: 'test', nativeFormatVersion: '1', sourceDigest: 'b'.repeat(64) };
    for (const mode of ['auto', 'required'] as const) {
      const selected = { ...request(), recovery: { mode, kind: 'conversation' as const, source } };
      expect(() => core.assertHarnessRequirements(selected, capabilities()))
        .toThrowError(error('configuration', 'required_recovery_unavailable'));
      expect(() => core.assertHarnessRequirements(selected, { ...capabilities(), recovery: { conversation: 'supported', checkpoint: 'unsupported' } }))
        .not.toThrow();
    }
  });

  it('validates lifecycle order without equating events, result, cancellation and stopping', () => {
    expect(core.validateHarnessLifecycle(['prepare', 'start', 'send', 'events_end', 'result', 'stop'])).toBe('terminal');
    expect(core.validateHarnessLifecycle(['prepare', 'start', 'send', 'events_end'])).toBe('sent');
    expect(core.validateHarnessLifecycle(['prepare', 'start', 'cancel', 'stop'])).toBe('started');
    expect(core.validateHarnessLifecycle(['prepare', 'start', 'cancel', 'result'])).toBe('terminal');
    expect(core.validateHarnessLifecycle(['prepare', 'start', 'send', 'result', 'events_end'])).toBe('terminal');
    for (const sequence of [['send'], ['start'], ['prepare', 'send'], ['result'],
      ['prepare', 'start', 'send', 'result', 'send'], ['prepare', 'prepare'], ['unknown']]) {
      expect(() => core.validateHarnessLifecycle(sequence)).toThrowError(error('protocol', 'invalid_harness_lifecycle'));
    }
  });

  it('requires an explicit bridge for v1; rejects unknown versions and missing methods', () => {
    expect(() => core.validateHarnessAdapter({ contractVersion: 99, adapter: {} }))
      .toThrowError(error('configuration', 'contract_version_incompatible'));
    expect(() => core.validateHarnessAdapter({ contractVersion: 1, adapter: { start: async () => legacyHandle() } }))
      .toThrowError(error('configuration', 'legacy_bridge_required'));
    expect(() => core.validateHarnessAdapter({ contractVersion: 2, adapter: { start() {} } }))
      .toThrowError(error('configuration', 'harness_method_missing'));
    expect(() => core.validateHarnessHandle({ result: Promise.resolve(result) }))
      .toThrowError(error('protocol', 'harness_handle_invalid'));
  });

  it('defines bridge mapping as deferred initial input, never as a second prompt channel', () => {
    const legacy = { start: async () => legacyHandle() };
    const normalized: HarnessAdapter = { prepare: async request => ({ request, capabilities: capabilities() }),
      start: async () => { throw new Error('not executed in contract test'); } };
    const bridge: core.HarnessV1Bridge = {
      sourceContractVersion: 1, targetContractVersion: 2, initialInputDelivery: 'legacy_start_on_first_send',
      source: legacy, adapter: normalized,
    };
    const adapter = core.validateHarnessAdapter({ contractVersion: 1, adapter: legacy }, bridge);
    expect(adapter.prepare).toBeTypeOf('function');
    expect(() => core.validateHarnessAdapter({ contractVersion: 1, adapter: {} }, bridge))
      .toThrowError(error('configuration', 'harness_method_missing'));
    expect(() => core.validateHarnessAdapter({ contractVersion: 1, adapter: legacy }, { ...bridge, initialInputDelivery: 'twice' }))
      .toThrowError(error('configuration', 'invalid_legacy_bridge'));
    expect(adapter).toBe(normalized);
    expect(() => core.validateHarnessAdapter({ contractVersion: 1, adapter: legacy }, { ...bridge, source: { start: legacy.start } }))
      .toThrowError(error('configuration', 'invalid_legacy_bridge'));
    expect(() => core.validateHarnessAdapter({ contractVersion: 1, adapter: legacy }, { ...bridge, adapter: {} }))
      .toThrowError(error('configuration', 'harness_method_missing'));
  });

  it('retains every Core identity field and rejects future data schemas', () => {
    const validated = core.validateRuntimeExecutionRequest(request());
    expect(validated).toMatchObject({ projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1',
      invocationId: 'invocation-1', executionVersion: 1, owner: { principalId: 'owner-1', hostInstanceId: 'host-1' },
      identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' } });
    for (const key of ['projectId', 'featureId', 'sessionId', 'invocationId', 'owner', 'identity', 'executionVersion']) {
      const incomplete: Record<string, unknown> = { ...request() };
      delete incomplete[key];
      expect(() => core.assertHarnessRequirements(core.validateRuntimeExecutionRequest(incomplete), capabilities()))
        .toThrowError(expect.objectContaining({ kind: 'validation' }));
    }
    expect(() => core.validateRuntimeExecutionRequest({ ...request(), schemaVersion: 2 }))
      .toThrowError(expect.objectContaining({ kind: 'validation' }));
    expect(() => core.validateRuntimeExecutionResult({ ...result, schemaVersion: 2 }))
      .toThrowError(error('protocol', 'unsupported_schema_version'));
    expect(() => core.validateRuntimeStopEvidence({ ...stopped, schemaVersion: 2 }))
      .toThrowError(error('protocol', 'unsupported_schema_version'));
    expect(core.classifyRuntimeEvent({ schemaVersion: 2, kind: 'message' }).outcome).toBe('invalid');
  });

  it('checks all handle methods without executing operations or consuming events', () => {
    let calls = 0;
    const unused = async (): Promise<never> => { calls++; throw new Error('must not be called by validation'); };
    const execution: HarnessHandle = { send: unused, cancel: unused, stop: unused, usage: unused,
      result: Promise.resolve(result), stopped: Promise.resolve(stopped),
      events: { [Symbol.asyncIterator]() { calls++; throw new Error('must not consume'); } } };
    expect(core.validateHarnessHandle(execution)).toBe(execution);
    for (const key of ['send', 'cancel', 'stop', 'usage', 'result', 'stopped', 'events']) {
      const missing: Record<string, unknown> = { ...execution };
      delete missing[key];
      expect(() => core.validateHarnessHandle(missing)).toThrowError(error('protocol', 'harness_handle_invalid'));
    }
    const adapter: HarnessAdapter = { prepare: unused, start: unused };
    expect(core.validateHarnessAdapter({ contractVersion: 2, adapter })).toBe(adapter);
    expect(calls).toBe(0);
  });

  it('keeps missing usage and cost null, and asynchronous errors distinct from successful receipts', async () => {
    expect(core.validateRuntimeUsageReport({ basis: 'reported', inputTokens: null, outputTokens: null, costUsdMicros: null }).costUsdMicros).toBeNull();
    const failure = new core.RuntimeError('provider', 'provider_unavailable');
    const adapter: HarnessAdapter = { prepare: async () => { throw failure; }, start: async () => { throw failure; } };
    await expect(adapter.prepare(request())).rejects.toBe(failure);
    await expect(adapter.start({ request: request(), capabilities: capabilities() })).rejects.toBe(failure);
  });
});
