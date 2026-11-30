import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createProcessBackedHarness as publicEntry } from '../../../../packages/core/src/adapters/composition.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { forceStopControlledGroup } from '../../../../packages/core/src/adapters/process/stop-escalation.ts';
import { createWorkResourceStopVerifier } from '../../../../packages/core/src/application/work-resource-stop.ts';
import type { WorkResourceSnapshot } from '../../../../packages/core/src/ports/work-resources.ts';
import * as transport from '../../../../packages/core/src/adapters/process/harness-process.ts';
import { CommandProcessError as transportError } from '../../../../packages/core/src/ports/command-process.ts';
import type { CommandProcessHandle, CommandProcessPort, CommandProcessResult } from '../../../../packages/core/src/ports/command-process.ts';

function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
const identity = { launchId: 'launch', pid: 42, processGroupId: 42, startTime: 'os-start' };
function fixture() {
  const result = deferred<CommandProcessResult>(), stopped = deferred<{ confirmed: boolean }>();
  const commit = deferred<{ launchId: string }>();
  const cancel = vi.fn(async () => ({ accepted: true }));
  const handle: CommandProcessHandle = { identity, output: { async *[Symbol.asyncIterator]() {} }, result: result.promise,
    stopped: stopped.promise, cancel, query: () => ({ identity, state: 'running', bufferedOutputBytes: 0 }) };
  let released = false;
  const start = vi.fn<CommandProcessPort['start']>(async (_r, confirm) => { await confirm(identity); released = true; return handle; });
  const context = { cwd: '/work/attempt', environment: Object.freeze({ SAFE: 'approved' }), toolEnvironment: {}, prompt: 'body', inputManifest: 'body' };
  const options = { process: { start }, argv: ['/trusted/runner'], confirm: vi.fn(() => commit.promise),
    inspectExecutable: vi.fn(async () => ({ path: '/trusted/runner', identity: 'trusted' })), executableIdentity: 'trusted' };
  const launch = () => transport.createHarnessProcessLauncher(options).start({ context, deadline: Date.now() + 900,
    commandTimeoutMs: 500, maxOutputBytes: 1024, onOutput: async () => undefined });
  const finish = (reason: CommandProcessResult['reason'] = null, exitCode = 0) => result.resolve({ reason, exitCode, signal: null,
    outputBytes: 0, droppedOutputBytes: 0, stop: { confirmed: true } });
  return { result, stopped, commit, cancel, handle, start, context, options, launch, finish, released: () => released };
}
afterEach(() => vi.useRealTimers());
it('exports the trusted Harness process registration entry', () => {
  expect(transport.createHarnessProcessLauncher).toBeTypeOf('function');
  expect(publicEntry).toBe(transport.createProcessBackedHarness);
});
it('waits for durable confirmation and passes fixed cwd/environment and bounded command budget', async () => {
  const f = fixture(); const pending = f.launch(); await vi.waitFor(() => expect(f.options.confirm).toHaveBeenCalledWith(identity));
  expect(f.released()).toBe(false); f.commit.resolve({ launchId: 'launch' }); const h = await pending;
  expect(f.start.mock.calls[0][0]).toMatchObject({ argv: ['/trusted/runner'], cwd: '/work/attempt', environment: { SAFE: 'approved' }, timeoutMs: 500, maxInputBytes: 65536 });
  f.finish(); f.stopped.resolve({ confirmed: false }); expect((await h.result).exitCode).toBe(0);
  expect(await h.stopped).toEqual({ confirmed: false });
});
it.each(['cancelled','timed_out','output_overflow','spawn_failed','supervisor_lost'] as const)('preserves process reason %s independently of stop', async reason => {
  const f = fixture(); f.commit.resolve({ launchId: 'launch' }); const h = await f.launch();
  f.finish(reason, 3); f.stopped.resolve({ confirmed: false }); expect(await h.result).toMatchObject({ reason, exitCode: 3 });
  expect(await h.stopped).toEqual({ confirmed: false });
});
it('shares one cancel/close/stop path and bounds unknown stop waits', async () => {
  vi.useFakeTimers(); const f = fixture(); f.commit.resolve({ launchId: 'launch' }); const h = await f.launch();
  const a = h.cancel(), b = h.cancel(), stop = h.stop(); h.close();
  expect(await a).toEqual({ accepted: true }); expect(await b).toEqual({ accepted: true });
  await vi.advanceTimersByTimeAsync(1000); expect(await stop).toEqual({ confirmed: false }); expect(f.cancel).toHaveBeenCalledTimes(1);
  f.finish('cancelled'); await h.result;
});
it('rejects pre-cancel and exhausted deadline without spawning', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  for (const extra of [{ signal: controller.signal, deadline: Date.now() + 500 }, { deadline: Date.now() }]) {
    await expect(transport.createHarnessProcessLauncher(f.options).start({ context: f.context, commandTimeoutMs: 500,
      maxOutputBytes: 1024, onOutput: async () => undefined, ...extra })).rejects.toThrow();
  }
  expect(f.start).not.toHaveBeenCalled();
});
it('consumes result concurrently with a stalled output callback, bounds the callback and requests stop', async () => {
  vi.useFakeTimers(); const f = fixture(); const sink = deferred<void>();
  Object.assign(f.handle, { output: { async *[Symbol.asyncIterator]() { yield { stream: 'stdout' as const, bytes: new Uint8Array(4) }; } } });
  f.commit.resolve({ launchId: 'launch' });
  const h = await transport.createHarnessProcessLauncher(f.options).start({ context: f.context, deadline: Date.now() + 900,
    commandTimeoutMs: 500, maxOutputBytes: 1024, onOutput: () => sink.promise });
  f.finish(null, 7); expect((await h.result).exitCode).toBe(7);
  await vi.advanceTimersByTimeAsync(1000); expect(await h.outputDone).toEqual({ reason: 'consumer_closed' });
  expect(f.cancel).toHaveBeenCalledTimes(1); sink.resolve();
});
it('does not release actual execution when durable commit crosses the session deadline', async () => {
  vi.useFakeTimers(); const f = fixture(); const pending = f.launch();
  const rejected = expect(pending).rejects.toMatchObject({ reason: 'session_deadline' });
  await vi.advanceTimersByTimeAsync(900); f.commit.resolve({ launchId: 'launch' }); await rejected;
  expect(f.released()).toBe(false); expect(f.start).toHaveBeenCalledTimes(1);
});
it('keeps startup confirmation failure distinct', async () => {
  const f = fixture(); f.options.confirm.mockImplementation(async () => { throw new transportError('confirmation_failed'); });
  await expect(f.launch()).rejects.toMatchObject({ reason: 'confirmation_failed' }); expect(f.released()).toBe(false);
});
it('never consumes another chunk while the single sink is blocked', async () => {
  vi.useFakeTimers(); const f = fixture(); let pulls = 0; const sink = deferred<void>();
  Object.assign(f.handle, { output: { async *[Symbol.asyncIterator]() { for (let i = 0; i < 100; i++) {
    pulls++; yield { stream: 'stdout' as const, bytes: new Uint8Array(1) };
  } } } });
  f.commit.resolve({ launchId: 'launch' });
  const h = await transport.createHarnessProcessLauncher(f.options).start({ context: f.context, deadline: Date.now() + 900,
    commandTimeoutMs: 500, maxOutputBytes: 1024, onOutput: () => sink.promise });
  await vi.advanceTimersByTimeAsync(400); expect(pulls).toBe(1);
  await vi.advanceTimersByTimeAsync(600); expect((await h.outputDone).reason).toBe('consumer_closed');
  expect(pulls).toBe(1); sink.resolve(); f.finish('cancelled'); f.stopped.resolve({ confirmed: false });
});
it('subtracts executable inspection from remaining session time', async () => {
  vi.useFakeTimers(); const f = fixture(); const deadline = Date.now() + 400;
  f.options.inspectExecutable.mockImplementation(async () => { await new Promise(r => setTimeout(r, 200)); return { path: '/trusted/runner', identity: 'trusted' }; });
  f.commit.resolve({ launchId: 'launch' });
  const pending = transport.createHarnessProcessLauncher(f.options).start({ context: f.context, deadline, commandTimeoutMs: 500,
    maxOutputBytes: 1024, onOutput: async () => undefined });
  await vi.advanceTimersByTimeAsync(200); const h = await pending;
  expect(f.start.mock.calls[0][0].timeoutMs).toBe(200); f.finish(); f.stopped.resolve({ confirmed: true }); await h.outputDone;
});
it('rejects changed executable identity and preserves start errors without retry', async () => {
  const f = fixture(); f.options.inspectExecutable.mockResolvedValue({ path: '/trusted/runner', identity: 'replaced' });
  await expect(f.launch()).rejects.toMatchObject({ reason: 'harness_executable_drift' }); expect(f.start).not.toHaveBeenCalled();
  const g = fixture(); g.start.mockRejectedValue(new Error('private-launch-failure'));
  await expect(g.launch()).rejects.toMatchObject({ reason: 'harness_process_start_failed' }); expect(g.start).toHaveBeenCalledTimes(1);
});
it.each(['overflow', 'throw', 'close'] as const)('bounds output consumption and shares stop when consumer %s', async mode => {
  const f = fixture(); let pulls = 0;
  Object.assign(f.handle, { output: { async *[Symbol.asyncIterator]() { for (let n = 0; n < 20; n++) { pulls++; yield { stream: 'stdout' as const, bytes: new Uint8Array(600) }; } } } });
  f.commit.resolve({ launchId: 'launch' });
  const h = await transport.createHarnessProcessLauncher(f.options).start({ context: f.context, deadline: Date.now() + 500,
    commandTimeoutMs: 500, maxOutputBytes: 1024, onOutput: async () => { if (mode === 'throw') throw new Error('sink-failed'); } });
  if (mode === 'close') h.close();
  expect((await h.outputDone).reason).toBe(mode === 'overflow' ? 'output_overflow' : 'consumer_closed');
  expect(pulls).toBeLessThanOrEqual(2); await h.cancel(); expect(f.cancel).toHaveBeenCalledTimes(1);
  f.finish(); f.stopped.resolve({ confirmed: false }); await h.result;
});

function registration() {
  const f = fixture();
  const ref = (purpose: string) => ({ projectId: 'project', artifactId: purpose, kind: 'execution-input', purpose, version: 1,
    contentHash: createHash('sha256').update('body').digest('hex'), sizeBytes: 4, locator: purpose, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  const request = validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
    owner: { principalId: 'owner', hostInstanceId: 'host' }, identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' },
    invocationId: 'invocation', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
    cwd: { root: 'managed-work', relativePath: 'attempt' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1024 }, recovery: { mode: 'new' } });
  const binding = { id: 'binding', projectId: 'project', canonicalPath: '/source', gitCommonDir: '/source/.git', repoIdentity: 'repo',
    revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 };
  const token = Object.freeze({ binding, authorizedRoot: '/work', canonicalPath: '/work/attempt', resourceKey: 'workspace:key' });
  const observed = { canonicalPath: '/work/attempt', gitCommonDir: '/source/.git', repoIdentity: 'repo', branch: 'approved',
    directoryIdentity: { device: '1', inode: '2', birthtimeNs: '3' }, headCommit: 'initial', hasUncommittedChanges: false };
  const workspace = { request, identity: { projectId: 'project', attemptId: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 },
    workspace: token, authority: { inspect: () => token, verify: async () => token }, workspaceRoots: { 'managed-work': '/work' },
    expectedBranch: 'approved', inspect: async () => observed, currentRequest: async () => request };
  let process: transport.HarnessProcess | undefined;
  const protocolStopped = deferred<import('../../../../packages/core/src/ports/runtime-execution.ts').RuntimeStopEvidence>();
  const deadline = Date.now() + 1000;
  const snapshot: WorkResourceSnapshot = { identity: workspace.identity, invocationId: request.invocationId, processIdentity: identity,
    leases: (['global', 'project', 'workspace'] as const).map(resourceKind => ({ id: resourceKind, createdAtUtcMs: 1, updatedAtUtcMs: 1,
      revision: 1, projectId: 'project', resourceKey: resourceKind, resourceKind, ownerKind: 'attempt', owner: 'owner',
      hostInstanceId: 'host', executionVersion: 1, state: 'held', leaseUntilUtcMs: deadline, processIdentity: { schemaVersion: 2, ...identity } })),
    managedProcesses: [] };
  const recoverStop = vi.fn(async (_identity: unknown) => ({ confirmed: true }));
  const verifier = createWorkResourceStopVerifier({ process: { recoverStop }, finalize: async () => true });
  const bound = publicEntry({ workspace, capabilities: { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unsupported',
    permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } },
    environmentNames: [], resolve: async request => ({ ...f.context, environment: {}, request }),
    process: f.options, deadline: () => deadline, resources: { snapshot: () => snapshot, verifier },
    connect: async (_prepared, context, launch) => ({
      async send() { process = await launch.start({ context, deadline, commandTimeoutMs: 500, maxOutputBytes: 1024, onOutput: async () => undefined });
        return { accepted: true, reason: null }; },
      cancel: async () => ({ accepted: (await process?.cancel())?.accepted ?? false, reason: null }),
      stop: async () => ({ schemaVersion: 1, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null }),
      stopped: protocolStopped.promise, result: new Promise(() => undefined), usage: async () => null,
      events: { async *[Symbol.asyncIterator]() {} },
    }),
  });
  return { ...f, bound, request, observed, protocolStopped, recoverStop, snapshot };
}
it('uses the real prepare/start/send registration and Core verifier for independent tool groups', async () => {
  const f = registration(); const p = await f.bound.adapter.prepare(f.request); const h = await f.bound.adapter.start(p);
  expect(f.start).not.toHaveBeenCalled(); f.commit.resolve({ launchId: 'launch' }); await h.send();
  f.finish(); f.stopped.resolve({ confirmed: true });
  Object.assign(f.snapshot, { managedProcesses: [{ kind: 'mcp', projectId: 'project', sessionId: 'session', serverId: 'tool', invocationId: 'invocation',
    executionVersion: 1, processIdentity: { ...identity, launchId: 'tool', pid: 43, processGroupId: 43 } }] });
  f.recoverStop.mockImplementation(async value => ({ confirmed: (value as { launchId: string }).launchId !== 'tool' }));
  f.protocolStopped.resolve({ schemaVersion: 1, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null });
  expect((await h.stopped).confirmed).toBe(false); expect(f.recoverStop).toHaveBeenCalledTimes(2);
});
it('confirms only after the real resource verifier proves the matching launch stopped', async () => {
  const f = registration(); const p = await f.bound.adapter.prepare(f.request); const h = await f.bound.adapter.start(p);
  f.commit.resolve({ launchId: 'launch' }); await h.send(); f.finish(); f.stopped.resolve({ confirmed: true });
  f.protocolStopped.resolve({ schemaVersion: 1, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null });
  expect((await h.stopped).confirmed).toBe(true); expect(f.recoverStop).toHaveBeenCalledWith(identity);
  expect((await h.stop()).confirmed).toBe(true); expect(f.recoverStop).toHaveBeenCalledTimes(1);
});
it('rejects a foreign durable process identity before invoking the resource verifier', async () => {
  const f = registration(); const p = await f.bound.adapter.prepare(f.request); const h = await f.bound.adapter.start(p);
  f.commit.resolve({ launchId: 'launch' }); await h.send(); f.finish(); f.stopped.resolve({ confirmed: true });
  Object.assign(f.snapshot, { processIdentity: { ...identity, startTime: 'foreign' } });
  f.protocolStopped.resolve({ schemaVersion: 1, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null });
  expect((await h.stopped).confirmed).toBe(false); expect(f.recoverStop).not.toHaveBeenCalled();
});
it.each(['pid_reuse', 'probe_failed', 'members_unknown'] as const)('keeps %s unconfirmed through the existing stop verifier without signalling unrelated processes', async mode => {
  const f = registration(); const p = await f.bound.adapter.prepare(f.request); const h = await f.bound.adapter.start(p);
  f.commit.resolve({ launchId: 'launch' }); await h.send(); f.finish(); f.stopped.resolve({ confirmed: true });
  let now = 0; const signalGroup = vi.fn(() => true);
  f.recoverStop.mockImplementation(async () => forceStopControlledGroup(identity, {
    readSupervisorRow: async () => mode === 'probe_failed' ? undefined : mode === 'members_unknown' ? null
      : { ...identity, startTime: 'reused', command: `supervisor ${identity.launchId}` },
    listGroupMembers: async () => undefined, signalGroup, delay: async ms => { now += ms; }, nowUtcMs: () => now,
  }, { confirmMs: 100, pollMs: 25 }));
  f.protocolStopped.resolve({ schemaVersion: 1, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null });
  expect((await h.stopped).confirmed).toBe(false); expect(signalGroup).not.toHaveBeenCalled();
});
it('blocks real launch after workspace drift between start and send', async () => {
  const f = registration(); const p = await f.bound.adapter.prepare(f.request); const h = await f.bound.adapter.start(p);
  f.observed.branch = 'other'; await expect(h.send()).rejects.toMatchObject({ reason: 'preparation_branch_drift' });
  expect(f.start).not.toHaveBeenCalled(); f.protocolStopped.resolve({ schemaVersion: 1, confirmed: false, checkedAtUtc: new Date().toISOString(), detail: 'unknown' });
  expect((await h.stopped).confirmed).toBe(false);
});
