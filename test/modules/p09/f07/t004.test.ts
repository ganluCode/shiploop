import { afterEach, describe, expect, it, vi } from 'vitest';
import { superviseExecution } from '../../../../packages/core/src/application/execution-supervision.ts';
import type { RuntimeSettlementInput } from '../../../../packages/core/src/application/runtime-settlement.ts';
import type { HarnessAdapter, HarnessHandle, HarnessCapabilities } from '../../../../packages/core/src/ports/harness-runtime.ts';
import type { RuntimeExecutionResult, RuntimeStopEvidence } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { createRuntimeExecutionService } from '../../../../packages/core/src/application/runtime-execution.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { createStaticRuntimeRegistry } from '../../../../packages/core/src/ports/runtime-registry.ts';
import { validateRuntimeExecutionRequest, validateRuntimeEvent } from '../../../../packages/core/src/ports/runtime-execution.ts';

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const caps: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unsupported',
  permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
function request() {
  const ref = (purpose: string) => ({ projectId: 'p', artifactId: `a-${purpose}`, kind: 'execution-input', purpose, version: 1,
    contentHash: 'a'.repeat(64), sizeBytes: 10, locator: `inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  return validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'p', featureId: 'f', sessionId: 's', executionVersion: 1,
    owner: { principalId: 'owner', hostInstanceId: 'host' }, identity: { purpose: 'work', runId: 'r', taskId: 't', attemptId: 'a' },
    invocationId: 'i', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
    cwd: { root: 'workspace', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, toolTimeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' } });
}
const complete: RuntimeExecutionResult = { schemaVersion: 1, terminal: 'completed', reason: null, exitCode: 0, signal: null,
  durationMs: 37, usage: null, lastEventSequence: 7 };
const evidence = (confirmed = false): RuntimeStopEvidence => ({ schemaVersion: 1, confirmed, checkedAtUtc: new Date().toISOString(), detail: confirmed ? null : 'external_resources_unknown' });
function fixture(capabilities = caps) {
  const result = deferred<RuntimeExecutionResult>(); const stopped = deferred<RuntimeStopEvidence>();
  const handle: { -readonly [K in keyof HarnessHandle]: HarnessHandle[K] } = { send: vi.fn(async () => ({ accepted: true, reason: null })),
    cancel: vi.fn(async () => ({ accepted: true, reason: null })), stop: vi.fn(async () => evidence()),
    usage: async () => null, result: result.promise, stopped: stopped.promise, events: { async *[Symbol.asyncIterator]() {} } };
  const configuration = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'provider', models: ['model'] }] }]);
  const registry = createStaticRuntimeRegistry([{ descriptor: { schemaVersion: 1, runtimeId: 'fake', contractVersion: 1, adapterVersion: 'test',
    providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] },
    adapter: { start: async () => handle } }], configuration);
  const service = createRuntimeExecutionService({ configuration, registry });
  const adapter: HarnessAdapter = { prepare: async request => ({ request, capabilities }), start: async () => handle };
  const scope = service.createHarnessScope({ runtimeId: 'fake', adapter, capabilities, maxExecutions: 4 });
  return { scope, result, stopped, handle, adapter };
}
afterEach(() => vi.useRealTimers());
describe('F-004 independent cancellation, stop and deadlines', () => {
  it('accepts typed tool events without permitting a conflicting payload discriminator', () => {
    const raw = { schemaVersion: 1, eventId: 'e', sequence: 1, occurredAtUtc: new Date().toISOString(), kind: 'tool_started', payload: { toolCallId: 'tool', toolName: 'command' } };
    const event = validateRuntimeEvent(raw);
    expect(validateRuntimeEvent(event)).toEqual(event);
    expect(() => validateRuntimeEvent({ ...event, payload: { ...event.payload, kind: 'usage' } })).toThrow(expect.objectContaining({ reason: 'payload_kind_mismatch' }));
  });
  it('deduplicates overlapping cancellation and stop control with independent evidence', async () => {
    vi.useFakeTimers(); const f = fixture(); const s = await f.scope.start(request());
    const a = s.cancel(); const b = s.cancel(); await Promise.all([a, b]);
    expect(f.handle.cancel).toHaveBeenCalledTimes(1);
    const stop = Reflect.get(s, 'stop') as HarnessHandle['stop'];
    const [x, y] = await Promise.all([stop(), stop()]);
    expect(x).toEqual(evidence()); expect(y).toBe(x); expect(await s.stopped).toEqual(x);
    expect(f.handle.stop).toHaveBeenCalledTimes(1); expect(s.query().stopConfirmed).toBe(false);
  });
  it('replays the original cancellation receipt after completion instead of replacing it with a late-cancel rejection', async () => {
    vi.useFakeTimers(); const f = fixture(); const s = await f.scope.start(request());
    const receipt = await s.cancel(); f.result.resolve(complete); await s.result;
    expect(await s.cancel()).toEqual(receipt); expect(await f.scope.cancel(request())).toEqual(receipt);
    expect(f.handle.cancel).toHaveBeenCalledTimes(1);
  });
  it('accepts independent verified stop evidence without settling or cancelling the result', async () => {
    vi.useFakeTimers(); const f = fixture(); f.handle.stop = vi.fn(async () => evidence(true));
    const s = await f.scope.start(request());
    expect(await s.stop()).toMatchObject({ confirmed: true }); expect(await s.stopped).toMatchObject({ confirmed: true });
    expect(s.query()).toMatchObject({ resultSettled: false, cancelAccepted: false, stopConfirmed: true });
    expect(f.handle.cancel).not.toHaveBeenCalled();
    f.result.resolve(complete); expect(await s.result).toEqual(complete); expect(vi.getTimerCount()).toBe(0);
  });
  it('bounds result observation even after resources have independently stopped', async () => {
    vi.useFakeTimers(); const f = fixture(); const s = await f.scope.start(request());
    f.stopped.resolve(evidence(true)); expect(await s.stopped).toMatchObject({ confirmed: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.query().resultSettled).toBe(true);
    expect(await s.result).toMatchObject({ terminal: 'timed_out', reason: 'session_deadline' });
    expect(f.handle.stop).not.toHaveBeenCalled();
  });
  it('rejects late cancellation without changing a completed result or inferring resource stop', async () => {
    vi.useFakeTimers(); const f = fixture(); const s = await f.scope.start(request()); f.result.resolve(complete);
    expect(await s.result).toEqual(complete); expect(await s.cancel()).toMatchObject({ accepted: false, reason: 'execution_terminal' });
    expect(f.handle.cancel).not.toHaveBeenCalled(); expect(s.query().stopConfirmed).toBeNull();
  });
  it('bounds a lost cancellation receipt and keeps a stop exception unknown', async () => {
    vi.useFakeTimers(); const f = fixture(); f.handle.cancel = vi.fn(() => new Promise<never>(() => {}));
    f.handle.stop = vi.fn(async () => { throw new Error('secret'); }); const s = await f.scope.start(request());
    const cancelling = s.cancel(); const observed = cancelling.catch(error => error);
    await vi.advanceTimersByTimeAsync(1000); expect(await observed).toMatchObject({ reason: 'cancel_wait_timeout' });
    const stop = Reflect.get(s, 'stop') as HarnessHandle['stop'];
    expect(await stop()).toMatchObject({ confirmed: false, detail: 'stop_control_failed' });
    expect(await s.stopped).toMatchObject({ confirmed: false });
  });
  it.each(['pending', 'rejected', 'throws', 'invalid'] as const)('keeps %s stop control unknown and ignores late confirmation', async fault => {
    vi.useFakeTimers(); const f = fixture(); const pending = deferred<RuntimeStopEvidence>();
    f.handle.stop = vi.fn(() => {
      if (fault === 'throws') throw new Error('private detail');
      if (fault === 'rejected') return Promise.reject(new Error('private detail'));
      if (fault === 'invalid') { const invalid = evidence(true); Reflect.set(invalid, 'schemaVersion', 99); return Promise.resolve(invalid); }
      return pending.promise;
    });
    const s = await f.scope.start(request()); const stopping = s.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await stopping).toMatchObject({ confirmed: false, detail: fault === 'pending' ? 'stop_wait_timeout' : 'stop_control_failed' });
    expect(await s.stopped).toMatchObject({ confirmed: false });
    pending.resolve(evidence(true)); f.stopped.resolve(evidence(true)); await Promise.resolve();
    expect(await s.stopped).toMatchObject({ confirmed: false }); expect(f.handle.stop).toHaveBeenCalledTimes(1);
  });
  it('keeps unverified external stopping unknown without requiring a PID', async () => {
    vi.useFakeTimers(); const f = fixture({ ...caps, stop: 'unverified' });
    const s = await f.scope.start(request());
    f.stopped.resolve(evidence(true));
    expect(await s.stopped).toMatchObject({ confirmed: false, detail: 'stop_capability_unknown' });
    expect(await s.stop()).toMatchObject({ confirmed: false, detail: 'stop_capability_unknown' });
    expect(f.handle.stop).not.toHaveBeenCalled();
  });
  it('preserves usage and event watermark on a tool timeout and retains that result against late completion', async () => {
    vi.useFakeTimers(); const f = fixture(); const input = request();
    const usage = { basis: 'reported' as const, inputTokens: 5, outputTokens: 2, costUsdMicros: null };
    f.handle.events = { async *[Symbol.asyncIterator]() {
      yield { schemaVersion: 1, eventId: 'e1', sequence: 3, occurredAtUtc: new Date().toISOString(), kind: 'usage', payload: { kind: 'usage', usage } };
      yield { schemaVersion: 1, eventId: 'e2', sequence: 4, occurredAtUtc: new Date().toISOString(), kind: 'tool_started', payload: { kind: 'tool_started', toolCallId: 'tool-1', toolName: 'command' } };
    } };
    const s = await f.scope.start({ ...input, limits: { ...input.limits, timeoutMs: 5000 } });
    for await (const _event of s.events) { /* tool remains running after stream exhaustion */ }
    await vi.advanceTimersByTimeAsync(1000);
    const value = await s.result;
    expect(value).toMatchObject({ terminal: 'timed_out', reason: 'tool_timeout', durationMs: 1000, usage, lastEventSequence: 4 });
    f.result.resolve(complete); expect(await s.result).toBe(value); expect(await s.stopped).toMatchObject({ confirmed: false });
  });
  it('still enforces the tool resource budget after a result has arrived', async () => {
    vi.useFakeTimers(); const f = fixture(); const input = request();
    f.handle.events = { async *[Symbol.asyncIterator]() {
      yield { schemaVersion: 1, eventId: 'e', sequence: 1, occurredAtUtc: new Date().toISOString(), kind: 'tool_started', payload: { kind: 'tool_started', toolCallId: 'tool', toolName: 'command' } };
    } };
    const s = await f.scope.start({ ...input, limits: { ...input.limits, timeoutMs: 5000 } });
    for await (const _event of s.events) { /* tool remains independently active */ }
    f.result.resolve(complete); const result = await s.result;
    expect(f.handle.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.handle.stop).toHaveBeenCalledTimes(1); expect(await s.result).toBe(result);
    expect(await s.stopped).toMatchObject({ confirmed: false });
  });
  it('clears finished tool timers and bounds a hanging event read and usage query', async () => {
    vi.useFakeTimers(); const f = fixture({ ...caps, usage: 'supported' }); const input = request();
    const gate = deferred<void>();
    f.handle.events = { async *[Symbol.asyncIterator]() {
      yield { schemaVersion: 1, eventId: 'e1', sequence: 1, occurredAtUtc: new Date().toISOString(), kind: 'tool_started', payload: { kind: 'tool_started', toolCallId: 'tool', toolName: 'command' } };
      yield { schemaVersion: 1, eventId: 'e2', sequence: 2, occurredAtUtc: new Date().toISOString(), kind: 'tool_finished', payload: { kind: 'tool_finished', toolCallId: 'tool', exitCode: 0, signal: null } };
      await gate.promise;
    } };
    f.handle.usage = () => new Promise(() => {});
    const s = await f.scope.start({ ...input, limits: { ...input.limits, timeoutMs: 3000 } });
    const iterator = s.events[Symbol.asyncIterator](); await iterator.next(); await iterator.next();
    const next = iterator.next().catch(error => error); const usage = s.usage().catch(error => error);
    await vi.advanceTimersByTimeAsync(1000); expect(s.query().resultSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await next).toMatchObject({ reason: 'session_deadline' });
    expect(await usage).toMatchObject({ reason: 'session_deadline' });
    expect(await s.result).toMatchObject({ reason: 'session_deadline', lastEventSequence: 2 });
    gate.resolve();
  });
  it('passes unknown stopping and the original result to supervision without retention or retry', async () => {
    vi.useFakeTimers(); const f = fixture(); const input = request(); const s = await f.scope.start(input);
    const quarantine = vi.fn(); const retain = vi.fn(async () => {}); const routeFailure = vi.fn(async () => true);
    const settle = vi.fn(async (_input: RuntimeSettlementInput) => ({ disposition: 'applied' as const, attemptId: 'a', status: 'interrupted' as const,
      reason: null, waitingFor: 'execution_uncertain' as const, runtimeCompleted: true, resultSaved: true, stopConfirmed: false, eventId: null }));
    const settled = <T>(promise: Promise<T>) => promise.then(value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
    const supervisor = superviseExecution({ request: input, runtime: s, controller: new AbortController(), result: settled(s.result), stopped: settled(s.stopped),
      recording: Promise.resolve({ status: 'rejected' as const, reason: new Error('recording_failed') }),
      options: { stopWaitMs: 50, drainWaitMs: 50, closeWaitMs: 50, retain, routeFailure }, settlement: { settle }, quarantine,
      evidenceRef: () => 'evidence', timeoutMs: 1000, timeoutReason: 'runtime_timeout', timeoutLayer: 'session', timeoutLimitMs: 1000 });
    f.result.resolve(complete); await vi.advanceTimersByTimeAsync(200);
    expect(await supervisor.completion).toMatchObject({ stopConfirmed: false, persisted: true, retained: false, error: 'cleanup_unconfirmed' });
    expect(settle.mock.calls[0]![0]).toMatchObject({ result: { status: 'fulfilled', value: complete }, stopped: { status: 'fulfilled', value: { confirmed: false } } });
    expect(quarantine).toHaveBeenCalled(); expect(retain).not.toHaveBeenCalled(); expect(routeFailure).not.toHaveBeenCalled();
    expect(f.handle.stop).toHaveBeenCalledTimes(1);
  });
  it.each(['prepare', 'start'] as const)('bounds pending %s and controls a late handle without a second launch', async stage => {
    vi.useFakeTimers(); const f = fixture(); const gate = deferred<void>(); const entered = deferred<void>();
    const start = vi.fn(f.adapter.start); f.adapter.start = start;
    if (stage === 'prepare') f.adapter.prepare = async input => { entered.resolve(); await gate.promise; return { request: input, capabilities: caps }; };
    else f.adapter.start = vi.fn(async () => { entered.resolve(); await gate.promise; return f.handle; });
    const starting = f.scope.start(request()); const failure = starting.catch(error => error); await entered.promise;
    await vi.advanceTimersByTimeAsync(1000); expect(await failure).toMatchObject({ reason: 'session_deadline' });
    gate.resolve(); await vi.advanceTimersByTimeAsync(0);
    if (stage === 'start') expect(f.handle.stop).toHaveBeenCalledTimes(1);
    else expect(start).not.toHaveBeenCalled();
    await expect(f.scope.start(request())).rejects.toMatchObject({ reason: 'session_deadline' });
    expect(f.handle.send).not.toHaveBeenCalled();
  });
  it.each(['rejected', 'throws'] as const)('does not turn a %s cancellation into stop evidence or overwrite a competing completion', async fault => {
    vi.useFakeTimers(); const f = fixture(); const gate = deferred<void>(); const entered = deferred<void>();
    f.handle.cancel = vi.fn(async () => { entered.resolve(); await gate.promise;
      if (fault === 'throws') throw new Error('control channel lost');
      return { accepted: false, reason: 'denied' };
    });
    const s = await f.scope.start(request()); const cancelling = s.cancel().catch(error => error); await entered.promise;
    f.result.resolve(complete); expect(await s.result).toEqual(complete); gate.resolve();
    if (fault === 'rejected') expect(await cancelling).toMatchObject({ accepted: false });
    else expect(await cancelling).toMatchObject({ reason: 'cancel_failed' });
    expect(s.query().stopConfirmed).toBeNull(); expect(await s.result).toEqual(complete);
  });
  it('classifies completion delivered past the deadline before the timer callback and retains its known metrics', async () => {
    vi.useFakeTimers(); const f = fixture(); const s = await f.scope.start(request());
    vi.setSystemTime(Date.now() + 1000); f.result.resolve(complete);
    expect(await s.result).toEqual({ ...complete, terminal: 'timed_out', reason: 'session_deadline' });
    expect(await s.stopped).toMatchObject({ confirmed: false });
  });
  it('returns a session timeout with known elapsed time and keeps stopped independent', async () => {
    vi.useFakeTimers(); const f = fixture(); const s = await f.scope.start(request());
    await vi.advanceTimersByTimeAsync(1000);
    expect(await s.result).toMatchObject({ terminal: 'timed_out', reason: 'session_deadline', durationMs: 1000, usage: null, lastEventSequence: null });
    expect(f.handle.stop).toHaveBeenCalledTimes(1);
    expect(await s.stopped).toMatchObject({ confirmed: false });
  });
});
