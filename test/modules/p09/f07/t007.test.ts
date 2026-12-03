import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as testing from '../../../../packages/core/src/adapters/testing.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function request() {
  const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`, kind: 'execution-input', purpose,
    version: 1, contentHash: hash(purpose), sizeBytes: Buffer.byteLength(purpose), locator: `execution-inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  return validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1',
    executionVersion: 1, owner: { principalId: 'principal-1', hostInstanceId: 'host-1' },
    identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1',
    strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
    cwd: { root: 'workspace', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, maxEvents: 100, maxOutputBytes: 100000 }, recovery: { mode: 'new' } });
}
function fixture(script: unknown = { schemaVersion: 1, steps: [] }, gates = {}) {
  const fake = testing.createFakeHarness({ script, gates, resolve: async request => ({ request, prompt: 'prompt', inputManifest: 'manifest', cwd: '/virtual/approved', environment: {} }) });
  return { ...fake, input: request() };
}
const events = async (handle: { events: AsyncIterable<unknown> }) => { const values = []; for await (const e of handle.events) values.push(e); return values; };
describe('F-007 deterministic memory Harness', () => {
  it('exports the reusable pure-memory adapter and contract checks', () => {
    expect(testing.createFakeHarness).toBeTypeOf('function');
    expect(testing.checkHarnessContract).toBeTypeOf('function');
    expect(testing.createFakeRuntimeGate).toBeTypeOf('function');
  });
  it('separates prepare/start/send, replays delivery and uses no filesystem for virtual I/O', async () => {
    const f = fixture({ schemaVersion: 1, steps: [{ op: 'read_input', purpose: 'prompt' }, { op: 'write_file', path: 'a.txt', content: 'approved' }, { op: 'read_file', path: 'a.txt' }, { op: 'message', role: 'assistant', text: 'done' }] });
    const prepared = await f.adapter.prepare(f.input); const h = await f.adapter.start(prepared);
    expect(f.files.size).toBe(0); const a = h.send(); const b = h.send(); expect(await a).toEqual(await b);
    expect((await h.result).terminal).toBe('completed'); expect(f.files.get('a.txt')).toBe('approved');
    expect((await events(h)).length).toBeGreaterThan(0); expect((await h.stopped).confirmed).toBe(true);
    await expect(f.adapter.start({ ...prepared })).rejects.toThrow();
  });
  it('runs real reusable contract assertions against an injected adapter', async () => {
    const f = fixture();
    const report = await testing.checkHarnessContract({ ...f, request: f.input, expected: { terminal: 'completed', exitCode: 0, stopped: true } });
    expect(report.result.terminal).toBe('completed');
    const bad = fixture({ schemaVersion: 1, result: { terminal: 'failed', reason: 'failure', exitCode: 2, signal: null, durationMs: null, usage: null }, steps: [] });
    await expect(testing.checkHarnessContract({ ...bad, request: bad.input, expected: { terminal: 'completed', exitCode: 0, stopped: true } })).rejects.toThrow();
  });
  it('rejects unsupported permissions, recovery and unbound preparation handles', async () => {
    const f = fixture();
    await expect(f.adapter.prepare({ ...f.input, permissions: { grants: ['network'], isolation: 'trusted_project' } })).rejects.toThrow();
    await expect(f.adapter.prepare({ ...f.input, recovery: { mode: 'required', kind: 'checkpoint', source: {} as never } })).rejects.toThrow();
    const other = fixture(); await expect(other.adapter.start(await f.adapter.prepare(f.input))).rejects.toThrow();
  });
  it.each([{ duplicate: [1] }, { drop: [1] }, { reorderAt: 1 }])('preserves deliberate raw event faults %j', async fault => {
    const f = fixture({ schemaVersion: 1, steps: [1,2,3].map(i => ({ op: 'message', role: 'assistant', text: `m${i}` })), lifecycle: { events: fault } });
    const h = await f.adapter.start(await f.adapter.prepare(f.input)); await h.send(); const raw = await events(h) as { sequence: number }[];
    expect(raw.map(e => e.sequence)).toEqual('duplicate' in fault ? [1,1,2,3] : 'drop' in fault ? [2,3] : [2,1,3]);
  });
  it('settles result before gated event closure without inventing event exhaustion', async () => {
    const end = testing.createFakeRuntimeGate(); const f = fixture({ schemaVersion: 1, steps: [], lifecycle: { events: { endGate: 'end' } } }, { end });
    const h = await f.adapter.start(await f.adapter.prepare(f.input)); await h.send(); let ended = false;
    const reading = events(h).then(v => { ended = true; return v; }); await h.result; expect(ended).toBe(false); end.release(); await reading;
  });
  it('allows early stream exhaustion independently of the final result', async () => {
    const result = testing.createFakeRuntimeGate(); const f = fixture({ schemaVersion: 1, steps: [], lifecycle: { result: { gate: 'result' } } }, { result });
    const h = await f.adapter.start(await f.adapter.prepare(f.input)); await h.send(); await events(h);
    let settled = false; void h.result.then(() => { settled = true; }); await Promise.resolve(); expect(settled).toBe(false); result.release(); await h.result;
  });
  it('retains missing usage and repeated cumulative observations without adding charges', async () => {
    const f = fixture({ schemaVersion: 1, steps: [1,2].map(() => ({ op: 'usage', inputTokens: 12, outputTokens: 3, costUsdMicros: null })) });
    const h = await f.adapter.start(await f.adapter.prepare(f.input)); expect(await h.usage()).toBeNull(); await h.send();
    const raw = await events(h) as any[]; expect(raw.map(e => e.payload.usage.inputTokens)).toEqual([12,12]);
    expect(await h.usage()).toMatchObject({ basis: 'synthetic', inputTokens: 12, accounting: 'cumulative' });
    expect((await h.result).usage).toBeNull();
  });
  it('cancels a gated execution once and retains the winning result', async () => {
    const wait = testing.createFakeRuntimeGate(); const f = fixture({ schemaVersion: 1, steps: [{ op: 'await_gate', name: 'wait' }] }, { wait });
    const h = await f.adapter.start(await f.adapter.prepare(f.input)); await h.send(); await h.cancel();
    const result = await h.result; expect(result.terminal).toBe('cancelled'); wait.release(); expect(await h.result).toBe(result); expect((await h.stop()).confirmed).toBe(true);
  });
  it('honors acceptOnly only on the first raw cancellation, as the legacy script does', async () => {
    const wait = testing.createFakeRuntimeGate();
    const f = fixture({ schemaVersion: 1, steps: [{ op: 'await_gate', name: 'wait' }], lifecycle: { cancel: { acceptOnly: true } } }, { wait });
    const h = await f.adapter.start(await f.adapter.prepare(f.input)); await h.send();
    expect((await h.cancel()).accepted).toBe(true);
    expect((await h.cancel()).accepted).toBe(true);
    vi.useFakeTimers();
    try {
      const outcome = Promise.race([h.result, new Promise<null>(resolve => setTimeout(() => resolve(null), 1))]);
      await vi.advanceTimersByTimeAsync(1);
      expect((await outcome)?.terminal).toBe('cancelled');
    } finally { wait.release(); vi.useRealTimers(); }
  });
  it('does not confuse cancellation acceptance or unknown stop with completion', async () => {
    const wait = testing.createFakeRuntimeGate(); const f = fixture({ schemaVersion: 1, steps: [{ op: 'await_gate', name: 'wait' }], lifecycle: { cancel: { acceptOnly: true }, stopped: { unconfirmed: true } } }, { wait });
    const h = await f.adapter.start(await f.adapter.prepare(f.input)); await h.send(); expect((await h.cancel()).accepted).toBe(true);
    let done = false; void h.result.then(() => { done = true; }); await Promise.resolve(); expect(done).toBe(false);
    wait.release(); await h.result; expect((await h.stopped).confirmed).toBe(false);
  });
  it('uses the existing execution scope for timeout and input conflicts', async () => {
    vi.useFakeTimers(); try {
      const wait = testing.createFakeRuntimeGate(); const f = fixture({ schemaVersion: 1, steps: [{ op: 'await_gate', name: 'wait' }] }, { wait });
      const scope = testing.createHarnessContractScope({ ...f, request: f.input }); const h = await scope.start(f.input);
      expect(await scope.start(structuredClone(f.input))).toBe(h);
      await expect(scope.start({ ...f.input, limits: { ...f.input.limits, maxEvents: 99 } })).rejects.toMatchObject({ reason: 'execution_input_conflict' });
      await h.send(); await vi.advanceTimersByTimeAsync(1001); expect((await h.result).terminal).toBe('timed_out'); expect((await h.stopped).confirmed).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it('preserves nonzero exit, rejects unknown gates and never executes real tool commands', async () => {
    const f = fixture({ schemaVersion: 1, steps: [], result: { terminal: 'failed', reason: 'process_exit', exitCode: 7, signal: null, durationMs: null, usage: null } });
    const report = await testing.checkHarnessContract({ ...f, request: f.input, expected: { terminal: 'failed', exitCode: 7, stopped: true } }); expect(report.result.exitCode).toBe(7);
    expect(() => fixture({ schemaVersion: 1, steps: [{ op: 'await_gate', name: 'absent' }] })).toThrow();
    expect(() => fixture({ schemaVersion: 1, steps: [{ op: 'tool_command', name: 'shell' }] })).toThrow();
  });
  it('checks synthetic usage and tool events through the real consumer validators', async () => {
    const f = fixture({ schemaVersion: 1, steps: [{ op: 'tool', name: 'virtual-tool', exitCode: 0 }, { op: 'usage', inputTokens: 4, outputTokens: 2, costUsdMicros: null }] });
    const report = await testing.checkHarnessContract({ ...f, request: f.input, expected: { terminal: 'completed', exitCode: 0, stopped: true } });
    expect(report.events).toHaveLength(3); expect(report.events[2].payload).toMatchObject({ kind: 'usage', usage: { basis: 'synthetic', inputTokens: 4 } });
  });
  it('supports reusable cancellation and unknown-stop contract scenarios', async () => {
    const wait = testing.createFakeRuntimeGate();
    const f = fixture({ schemaVersion: 1, steps: [{ op: 'await_gate', name: 'wait' }], lifecycle: { stopped: { unconfirmed: true } } }, { wait });
    const report = await testing.checkHarnessContract({ ...f, request: f.input, afterSend: async h => { await h.cancel(); }, expected: { terminal: 'cancelled', exitCode: null, stopped: false } });
    expect(report.stopped.confirmed).toBe(false);
  });
  it('keeps completion when late cancellation loses the race', async () => {
    const f = fixture(); const h = await f.adapter.start(await f.adapter.prepare(f.input)); await h.send();
    const result = await h.result; expect((await h.cancel()).accepted).toBe(false); expect(await h.result).toBe(result);
  });
  it('bounds duplicate output without normalizing away the injected violation', async () => {
    const f = fixture({ schemaVersion: 1, steps: [{ op: 'message', role: 'assistant', text: 'a' }, { op: 'message', role: 'assistant', text: 'b' }], lifecycle: { events: { duplicate: [1] } } });
    const h = await f.adapter.start(await f.adapter.prepare({ ...f.input, limits: { ...f.input.limits, maxEvents: 2 } })); await h.send();
    expect((await h.result).reason).toBe('fake_output_limit'); expect((await events(h)).map((e: any) => e.sequence)).toEqual([1,1]);
  });
  it('retains deliberately unknown terminal evidence for the real consumer to reject', async () => {
    const f = fixture({ schemaVersion: 1, steps: [], lifecycle: { result: { terminalOverride: 'unknown_terminal' } } });
    const scope = testing.createHarnessContractScope({ ...f, request: f.input }); const h = await scope.start(f.input); await h.send();
    await expect(h.result).rejects.toMatchObject({ reason: 'unknown_terminal' });
  });

});
