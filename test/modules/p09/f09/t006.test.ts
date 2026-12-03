import { describe, expect, it, vi } from 'vitest';
import { createHarnessExecutionScope } from '../../../../packages/core/src/application/harness-execution.ts';
import { controlHarness } from '../../../../packages/core/src/application/harness-control.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { HarnessCapabilities, HarnessHandle } from '../../../../packages/core/src/ports/harness-runtime.ts';
import type { RuntimeExecutionRequest, RuntimeExecutionResult, RuntimeStopEvidence } from '../../../../packages/core/src/ports/runtime-execution.ts';

const capabilities: HarnessCapabilities = {
  initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unsupported',
  permissions: {}, isolation: { trusted_project: 'supported' },
  recovery: { conversation: 'unsupported', checkpoint: 'unsupported' },
};
const request = (): RuntimeExecutionRequest => validateRuntimeExecutionRequest({
  schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
  owner: { principalId: 'owner', hostInstanceId: 'host' },
  identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' },
  invocationId: 'invocation', strategy: { runtime: 'codex', provider: 'provider', model: 'model' },
  prompt: { projectId: 'project', artifactId: 'prompt', kind: 'execution-input', purpose: 'prompt', version: 1,
    contentHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sizeBytes: 0,
    locator: 'prompt', mediaType: 'text/plain', origin: { kind: 'artifact' } },
  inputManifest: { projectId: 'project', artifactId: 'manifest', kind: 'execution-input', purpose: 'manifest', version: 1,
    contentHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', sizeBytes: 0,
    locator: 'manifest', mediaType: 'application/json', origin: { kind: 'artifact' } },
  cwd: { root: 'managed-work', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' },
  limits: { timeoutMs: 1000, maxEvents: 8, maxOutputBytes: 1024 }, recovery: { mode: 'new' },
});
const evidence = (confirmed: boolean, detail: string | null = null): RuntimeStopEvidence => ({
  schemaVersion: 1, confirmed, checkedAtUtc: '2026-01-01T00:00:00.000Z', detail,
});
const completed = (): RuntimeExecutionResult => ({ schemaVersion: 1, terminal: 'completed', reason: null,
  exitCode: 0, signal: null, durationMs: 1, usage: null, lastEventSequence: 1 });
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function handle(result: Promise<RuntimeExecutionResult>, stopped: Promise<RuntimeStopEvidence>, control?: {
  cancel?: () => Promise<{ accepted: boolean; reason: string | null }>;
  stop?: () => Promise<RuntimeStopEvidence>;
}): HarnessHandle {
  const cancel = control?.cancel ?? (async () => ({ accepted: true, reason: null }));
  const stop = control?.stop ?? (async () => evidence(false, 'unknown'));
  return { result, stopped, cancel, stop, send: async () => ({ accepted: true, reason: null }), usage: async () => null,
    events: { async *[Symbol.asyncIterator]() {} } };
}

describe('P09-F006 Codex supervision and independent stop evidence', () => {
  it('cancels before send without preparing or starting the CLI', async () => {
    const prepared = vi.fn(async (value: RuntimeExecutionRequest) => ({ request: value, capabilities }));
    const started = vi.fn(async () => { throw new Error('CLI must not start'); });
    const scope = createHarnessExecutionScope({ runtimeId: 'codex', adapter: { prepare: prepared, start: started }, capabilities, maxExecutions: 2 },
      () => ({ schemaVersion: 1, adapterVersion: 'test', runtimeId: 'codex', contractVersion: 2, providers: [{ providerId: 'provider', models: ['model'] }], isolationModes: ['trusted_project'], permissionGrants: [] }),
      (_request, h) => ({ invocationId: _request.invocationId, query: () => ({ invocationId: _request.invocationId, eventsEnded: false, resultSettled: false, cancelAccepted: false, stopConfirmed: null }), diagnostics: () => [], result: h.result as Promise<RuntimeExecutionResult>, stopped: h.stopped as Promise<RuntimeStopEvidence>, cancel: h.cancel as import('../../../../packages/core/src/application/runtime-execution.ts').RuntimeSession['cancel'], events: h.events as AsyncIterable<import('../../../../packages/core/src/ports/runtime-execution.ts').RuntimeEvent> }));
    const pending = scope.start(request());
    const receipt = await scope.cancel(request());
    expect(receipt).toEqual({ accepted: true, reason: null });
    await expect(pending).rejects.toMatchObject({ reason: 'execution_cancelled' });
    expect(prepared).not.toHaveBeenCalled(); expect(started).not.toHaveBeenCalled();
  });

  it('shares concurrent cancellation and never treats acceptance as stop confirmation', async () => {
    const result = deferred<RuntimeExecutionResult>(); const stopped = deferred<RuntimeStopEvidence>();
    let cancelCount = 0;
    const raw = handle(result.promise, stopped.promise, { cancel: async () => { cancelCount++; return { accepted: true, reason: null }; } });
    const scope = createHarnessExecutionScope({ runtimeId: 'codex', adapter: {
      prepare: async value => ({ request: value, capabilities }), start: async () => raw,
    }, capabilities, maxExecutions: 2 }, () => ({ schemaVersion: 1, adapterVersion: 'test', runtimeId: 'codex', contractVersion: 2,
      providers: [{ providerId: 'provider', models: ['model'] }], isolationModes: ['trusted_project'], permissionGrants: [] }),
      (_request, h) => ({ invocationId: _request.invocationId, query: () => ({ invocationId: _request.invocationId, eventsEnded: false, resultSettled: false, cancelAccepted: false, stopConfirmed: null }), diagnostics: () => [], result: h.result as Promise<RuntimeExecutionResult>, stopped: h.stopped as Promise<RuntimeStopEvidence>, cancel: h.cancel as import('../../../../packages/core/src/application/runtime-execution.ts').RuntimeSession['cancel'], events: h.events as AsyncIterable<import('../../../../packages/core/src/ports/runtime-execution.ts').RuntimeEvent> }));
    const session = await scope.start(request());
    const [one, two] = await Promise.all([session.cancel(), session.cancel()]);
    expect(one).toEqual({ accepted: true, reason: null }); expect(two).toEqual(one); expect(cancelCount).toBe(1);
    expect((await Promise.race([session.stopped, Promise.resolve(evidence(false, 'pending'))]))).toMatchObject({ confirmed: false });
    stopped.resolve(evidence(false, 'process_exit_without_census')); result.resolve(completed());
    expect(await session.result).toMatchObject({ terminal: 'completed' }); expect((await session.stopped).confirmed).toBe(false);
  });

  it('keeps completion authoritative when cancellation arrives after the terminal result', async () => {
    const result = Promise.resolve(completed()); const stopped = Promise.resolve(evidence(false, 'lease_expired'));
    let cancelCount = 0;
    const controlled = controlHarness(request(), handle(result, stopped, { cancel: async () => { cancelCount++; return { accepted: true, reason: null }; } }), 0, capabilities);
    await controlled.result;
    await expect(controlled.cancel()).resolves.toEqual({ accepted: false, reason: 'execution_terminal' });
    expect(cancelCount).toBe(0); expect((await controlled.stopped).confirmed).toBe(false);
  });

  it('maps deadline and stop control failures to bounded diagnostics without hanging the result', async () => {
    vi.useFakeTimers();
    try {
      const result = deferred<RuntimeExecutionResult>(); const stopped = deferred<RuntimeStopEvidence>(); let stops = 0;
      const controlled = controlHarness(request(), handle(result.promise, stopped.promise, {
        stop: async () => { stops++; throw new Error('controller unavailable'); },
      }), Date.now(), capabilities);
      await vi.advanceTimersByTimeAsync(1001);
      expect(await controlled.result).toMatchObject({ terminal: 'timed_out', reason: 'session_deadline' });
      expect(stops).toBe(1); expect((await controlled.stopped).confirmed).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
