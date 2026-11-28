import { describe, expect, it, vi } from 'vitest';
import { createRuntimeExecutionService } from '../../../../packages/core/src/application/runtime-execution.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { createStaticRuntimeRegistry } from '../../../../packages/core/src/ports/runtime-registry.ts';
import { validateRuntimeExecutionRequest, RuntimeError } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { RuntimeExecutionResult } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { HarnessCapabilities, HarnessPreparedExecution } from '../../../../packages/core/src/ports/harness-runtime.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const caps: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unsupported',
  permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
function request() {
  const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`, kind: 'execution-input', purpose,
    version: 1, contentHash: 'a'.repeat(64), sizeBytes: 10, locator: `execution-inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  return validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1',
    executionVersion: 1, owner: { principalId: 'principal-1', hostInstanceId: 'host-1' },
    identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1',
    strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
    cwd: { root: 'workspace', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' } });
}
function fixture(maxExecutions = 16) {
  const prepared = deferred<void>();
  const started = deferred<void>();
  const delivered = deferred<void>();
  const enteredPrepare = deferred<void>();
  const enteredStart = deferred<void>();
  const enteredSend = deferred<void>();
  const result = deferred<RuntimeExecutionResult>();
  const send = vi.fn(async () => { enteredSend.resolve(); await delivered.promise; return { accepted: true, reason: null }; });
  const cancel = vi.fn(async () => ({ accepted: true, reason: null }));
  const handle = { send, cancel, stop: async () => ({ schemaVersion: 1 as const, confirmed: false, checkedAtUtc: '2026-11-27T00:00:00.000Z', detail: null }),
    usage: async () => null, result: result.promise, stopped: new Promise<never>(() => {}),
    events: { async *[Symbol.asyncIterator]() {} } };
  const adapter = {
    prepare: vi.fn(async (request: HarnessPreparedExecution['request']) => { enteredPrepare.resolve(); await prepared.promise; return { request, capabilities: caps }; }),
    start: vi.fn(async (_value: HarnessPreparedExecution) => { enteredStart.resolve(); await started.promise; return handle; }),
  };
  const legacyStart = vi.fn(async () => { throw new Error('must not start v1'); });
  const configuration = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'provider', models: ['model'] }] }]);
  const registry = createStaticRuntimeRegistry([{ descriptor: { schemaVersion: 1, runtimeId: 'fake', contractVersion: 1,
    adapterVersion: 'test', providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] }, adapter: { start: legacyStart } }], configuration);
  const service = createRuntimeExecutionService({ configuration, registry });
  const scope = service.createHarnessScope({ runtimeId: 'fake', adapter, capabilities: caps, maxExecutions });
  const ready = () => { prepared.resolve(); started.resolve(); delivered.resolve(); };
  return { scope, service, adapter, handle, legacyStart, prepared, started, delivered, enteredPrepare, enteredStart, enteredSend, result, ready };
}
const completed: RuntimeExecutionResult = { schemaVersion: 1, terminal: 'completed', reason: null, exitCode: 0, signal: null,
  durationMs: 10, usage: null, lastEventSequence: 0 };
const reason = (reason: string) => expect.objectContaining({ reason });

describe('F-003 trusted execution scope', () => {
  it('separates preflight/prepare/start/send and shares overlapping start/send and result', async () => {
    const f = fixture(); const input = request();
    f.service.prepare(input); expect(f.adapter.prepare).not.toHaveBeenCalled();
    await expect(f.scope.send(input)).rejects.toEqual(reason('send_before_start'));
    const first = f.scope.start(input); await f.enteredPrepare.promise;
    const second = f.scope.start(structuredClone(input));
    expect(f.adapter.prepare).toHaveBeenCalledTimes(1);
    f.prepared.resolve(); await f.enteredStart.promise;
    expect(f.adapter.start).toHaveBeenCalledTimes(1); expect(f.handle.send).not.toHaveBeenCalled();
    f.started.resolve(); const session = await first; expect(await second).toBe(session);
    const a = session.send(); await f.enteredSend.promise;
    const b = f.scope.send(input); expect(f.handle.send).toHaveBeenCalledTimes(1);
    for await (const _event of session.events) { /* stream can finish while send is blocked */ }
    expect(session.query()).toMatchObject({ eventsEnded: true, resultSettled: false });
    f.delivered.resolve(); expect(await a).toBe(await b);
    expect(await f.scope.start(input)).toBe(session);
    f.result.resolve(completed); expect(await session.result).toEqual(completed);
    await expect(session.send()).rejects.toEqual(reason('execution_terminal'));
    expect((await f.scope.start(input)).result).toBe(session.result);
    expect(f.legacyStart).not.toHaveBeenCalled();
  });
  it('consumes result independently while the event stream is still open', async () => {
    const f = fixture(); f.ready();
    const entered = deferred<void>(); const end = deferred<void>();
    f.handle.events = { async *[Symbol.asyncIterator]() { entered.resolve(); await end.promise; } };
    const s = await f.scope.start(request());
    const reading = (async () => { for await (const _event of s.events) { /* empty */ } })();
    await entered.promise; f.result.resolve(completed);
    expect(await s.result).toEqual(completed);
    expect(s.query()).toMatchObject({ resultSettled: true, eventsEnded: false });
    end.resolve(); await reading; expect(s.query().eventsEnded).toBe(true);
  });
  it('rejects changed input, replacement prompt, stale generations and owner drift', async () => {
    const f = fixture(); f.ready(); const input = request(); const s = await f.scope.start(input);
    await expect(f.scope.start({ ...input, prompt: { ...input.prompt, contentHash: 'b'.repeat(64) } })).rejects.toEqual(reason('execution_input_conflict'));
    await expect(f.scope.start({ ...input, executionVersion: 2 })).rejects.toEqual(reason('execution_identity_conflict'));
    await expect(f.scope.start({ ...input, owner: { ...input.owner, hostInstanceId: 'other-host' } })).rejects.toEqual(reason('execution_identity_conflict'));
    await expect(Reflect.apply(s.send, s, ['arbitrary prompt'])).rejects.toEqual(reason('initial_input_only'));
    expect(f.handle.send).not.toHaveBeenCalled();
  });
  it('retains the original startup failure and never retries an unknown start outcome', async () => {
    const f = fixture(); f.prepared.resolve();
    const error = new RuntimeError('process', 'unknown_start_outcome');
    const first = f.scope.start(request()); await f.enteredStart.promise; f.started.reject(error);
    await expect(first).rejects.toBe(error);
    await expect(f.scope.start(request())).rejects.toBe(error);
    expect(f.adapter.start).toHaveBeenCalledTimes(1);
  });
  it('retains delivery failure without redelivering', async () => {
    const f = fixture(); f.prepared.resolve(); f.started.resolve();
    const s = await f.scope.start(request()); const error = new RuntimeError('process', 'unknown_delivery_outcome');
    const first = s.send(); await f.enteredSend.promise; f.delivered.reject(error);
    await expect(first).rejects.toBe(error); await expect(s.send()).rejects.toBe(error);
    expect(f.handle.send).toHaveBeenCalledTimes(1);
  });
  it('cancels preparation without waiting for the adapter and prevents a late handle', async () => {
    const f = fixture(); const first = f.scope.start(request()); await f.enteredPrepare.promise;
    await expect(f.scope.cancel(request())).resolves.toEqual({ accepted: true, reason: null });
    await expect(first).rejects.toEqual(reason('execution_cancelled'));
    f.prepared.resolve(); await Promise.resolve();
    expect(f.adapter.start).not.toHaveBeenCalled();
    await expect(f.scope.start(request())).rejects.toEqual(reason('execution_cancelled'));
  });
  it('cancels blocked delivery, retains first settlement and ignores late replies', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(); f.prepared.resolve(); f.started.resolve();
      const s = await f.scope.start(request()); const sending = s.send(); await f.enteredSend.promise;
      await s.cancel(); await expect(sending).rejects.toEqual(reason('execution_cancelled'));
      f.result.resolve({ ...completed, terminal: 'cancelled', reason: 'cancelled' });
      const value = await s.result;
      await vi.advanceTimersByTimeAsync(5000); f.delivered.resolve();
      expect(await s.result).toBe(value); await expect(s.send()).rejects.toEqual(reason('execution_terminal'));
      expect(f.handle.send).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it('rejects capability and prepared input drift before establishing a handle', async () => {
    const f = fixture();
    f.adapter.prepare.mockImplementation(async input => ({ request: { ...input, prompt: { ...input.prompt, contentHash: 'b'.repeat(64) } }, capabilities: caps }));
    await expect(f.scope.start(request())).rejects.toEqual(reason('prepared_input_drift'));
    expect(f.adapter.start).not.toHaveBeenCalled();
    const unsupported = fixture();
    const invalid = { ...request(), permissions: { grants: ['kernel'], isolation: 'trusted_project' } };
    await expect(unsupported.scope.start(invalid)).rejects.toMatchObject({ kind: 'permission' });
    expect(unsupported.adapter.prepare).not.toHaveBeenCalled();
  });
  it('isolates approved input from caller mutations through prepare and send', async () => {
    const f = fixture(); const input = request(); const starting = f.scope.start(input);
    await f.enteredPrepare.promise;
    Reflect.set(input.prompt, 'contentHash', 'b'.repeat(64));
    f.ready(); const s = await starting; await s.send();
    const approved = f.adapter.start.mock.calls[0]![0];
    expect(approved.request.prompt.contentHash).toBe('a'.repeat(64));
    expect(Object.isFrozen(approved.request.prompt)).toBe(true);
    expect(f.handle.send.mock.calls[0]).toEqual([]);
  });
  it('cleans up a late handle after cancellation while start is pending', async () => {
    const f = fixture(); f.prepared.resolve(); const starting = f.scope.start(request());
    await f.enteredStart.promise;
    await f.scope.cancel(request()); await expect(starting).rejects.toEqual(reason('execution_cancelled'));
    const cancelled = deferred<void>();
    f.handle.cancel.mockImplementation(async () => { cancelled.resolve(); return { accepted: true, reason: null }; });
    f.started.resolve(); await cancelled.promise;
    expect(f.handle.send).not.toHaveBeenCalled();
    await expect(f.scope.start(request())).rejects.toEqual(reason('execution_cancelled'));
    expect(f.adapter.start).toHaveBeenCalledTimes(1);
  });
  it('prevents a queued send from reaching the adapter when cancellation wins', async () => {
    const f = fixture(); f.ready(); const s = await f.scope.start(request());
    const sending = s.send(); await s.cancel();
    await expect(sending).rejects.toEqual(reason('execution_cancelled'));
    expect(f.handle.send).not.toHaveBeenCalled();
  });
  it('treats rejected results as terminal without a second execution', async () => {
    const f = fixture(); f.ready(); const s = await f.scope.start(request());
    f.result.reject(new RuntimeError('process', 'original_failure'));
    await expect(s.result).rejects.toEqual(reason('original_failure'));
    await expect(s.send()).rejects.toEqual(reason('execution_terminal'));
    expect(await f.scope.start(request())).toBe(s);
    expect(f.adapter.start).toHaveBeenCalledTimes(1);
  });
  it('fails closed on capacity without evicting identities', async () => {
    const f = fixture(1); f.ready(); const input = request(); const s = await f.scope.start(input);
    f.result.resolve(completed); await s.result;
    await expect(f.scope.start({ ...input, invocationId: 'another' })).rejects.toEqual(reason('execution_scope_full'));
    expect(await f.scope.start(input)).toBe(s); expect(f.adapter.start).toHaveBeenCalledTimes(1);
  });
});
