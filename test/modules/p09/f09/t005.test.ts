import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createCodexPreparation } from '../../../../packages/host/src/runtime/codex-preparation.js';
import type { CodexPreparationOptions } from '../../../../packages/host/src/runtime/codex-preparation.js';
import { createCodexAdapter } from '../../../../packages/host/src/runtime/index.js';
import { CommandProcessError, validateRuntimeExecutionRequest, validateRuntimeEvent, validateRuntimeExecutionResult } from '../../../../packages/core/src/index.js';
import type { RuntimeExecutionRequest, CommandProcessPort, CommandProcessOutput, CommandProcessResult, HarnessHandle } from '../../../../packages/core/src/index.js';

type Mutable<T> = T extends (...args: never[]) => unknown ? T : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const refId = '11111111-1111-4111-8111-111111111111';
function fixture() {
  const prompt = '私有 prompt ; $(secret)';
  const ref = (purpose: string, body: string) => ({ projectId: 'project', artifactId: purpose, kind: 'execution-input', purpose,
    version: 1, contentHash: hash(body), sizeBytes: Buffer.byteLength(body), locator: purpose, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  const request = validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
    owner: { principalId: 'owner', hostInstanceId: 'host' }, identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' },
    invocationId: 'invocation', strategy: { runtime: 'codex', provider: 'provider', model: 'model' }, prompt: ref('prompt', prompt), inputManifest: ref('manifest', '{}'),
    cwd: { root: 'managed-work', relativePath: 'attempt' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' },
    workAccess: { schemaVersion: 1, projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt', invocationId: 'invocation', executionVersion: 1,
      owner: { principalId: 'owner', hostInstanceId: 'host' }, strategy: { runtime: 'codex', provider: 'provider', model: 'model' },
      permissions: { grants: [], isolation: 'trusted_project' }, grantId: refId, policyDigest: hash('policy'),
      authentication: { status: 'ready', digest: hash('auth'), sourceRef: refId, kind: 'local_login' }, resources: { digest: hash('resources'), entries: [] } } }) as Mutable<RuntimeExecutionRequest>;
  const token = { binding: { id: 'binding', projectId: 'project', canonicalPath: '/repo', gitCommonDir: '/repo/.git', repoIdentity: 'repo',
    revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 }, authorizedRoot: '/work', canonicalPath: '/work/attempt', resourceKey: 'workspace:key' };
  const observed = { canonicalPath: '/work/attempt', gitCommonDir: '/repo/.git', repoIdentity: 'repo', branch: 'approved', directoryIdentity: { device: '1', inode: '2', birthtimeNs: '3' } };
  const currentRequest = vi.fn(async () => request);
  const resolve = vi.fn(async (r: RuntimeExecutionRequest) => ({ request: r, cwd: '/work/attempt', prompt, inputManifest: '{}', environment: {} }));
  const verify = vi.fn<CodexPreparationOptions['verifyNative']>(async binding => ({ binding, hookLoaded: true, configurationIsolated: true, authenticationBound: true }));
  const verifyWorkspace = vi.fn(async () => token);
  const options: Mutable<CodexPreparationOptions> = {
    executable: '/opt/codex', executableIdentity: 'file:verified',
    probe: { available: true, version: '0.155.1', jsonl: 'supported', authentication: 'supported',
      capabilities: { initialInput: 'supported', cancel: 'unverified', stop: 'unverified', usage: 'unverified', permissions: {},
        isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } } },
    workspace: { request, identity: { projectId: 'project', attemptId: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 },
      workspace: token, authority: { inspect: t => { if (t !== token) throw Error('forged'); return token; }, verify: verifyWorkspace },
      workspaceRoots: { 'managed-work': '/work' }, expectedBranch: 'approved', inspect: async () => observed, currentRequest },
    environmentPolicy: { bindings: [{ name: 'TMPDIR', reference: refId, target: 'shared' }],
      authorize: async () => ({ state: 'ready', environmentRefs: [refId], authentication: { kind: 'local_login', sourceRef: refId, pluginId: null, environmentRefs: [] } }),
      resolve: async () => '/private/temp' }, resolve,
    native: { capabilities: { versionVerified: true, sandbox: true, commandInterception: true, trustedHook: true, allowedCommands: false },
      allowedCommands: [], controller: { authorize: async () => { throw Error('unused'); }, execute: async () => { throw Error('unused'); }, executeProcess: async () => { throw Error('unused'); } } },
    verifyNative: verify,
  };
  return { request, token, observed, currentRequest, resolve, verify, options, prompt, verifyWorkspace, build: () => createCodexPreparation(options) };
}


function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const identity = { launchId: 'launch', pid: 123, processGroupId: 123, startTime: 'os-start' };
const exit: CommandProcessResult = { exitCode: 0, signal: null, reason: null, outputBytes: 200, droppedOutputBytes: 0, stop: { confirmed: true } };
function transport(maxExecutions = 8) {
  const f = fixture(); f.options.probe.capabilities.permissions['fs.read'] = 'supported';
  const confirmation = deferred<{ launchId: string }>();
  const entered = deferred<void>(), consumed = deferred<void>(), close = deferred<void>();
  const frame = deferred<CommandProcessOutput>();
  const result = deferred<CommandProcessResult>();
  const confirmed = vi.fn(async () => confirmation.promise);
  const stdin: Uint8Array[] = [];
  const cancel = vi.fn(async () => ({ accepted: true }));
  const start = vi.fn<CommandProcessPort['start']>(async (command, confirm) => {
    entered.resolve();
    try { await confirm(identity); } catch { throw new CommandProcessError('confirmation_failed'); }
    stdin.push(new Uint8Array(command.stdin!));
    return { identity, output: (async function* () { yield await frame.promise; consumed.resolve(); await close.promise; })(),
      result: result.promise, stopped: Promise.resolve({ confirmed: true }), cancel,
      query: () => ({ identity, state: 'running', bufferedOutputBytes: 0 }) };
  });
  const adapter = createCodexAdapter({ preparation: request => ({ ...f.options, workspace: { ...f.options.workspace, request,
    identity: { ...f.options.workspace.identity, executionVersion: request.executionVersion } } }), process: { start }, confirm: confirmed,
    inspectExecutable: async path => ({ path, identity: f.options.executableIdentity }), maxExecutions, now: () => 10 });
  const frames = (values: unknown[]) => frame.resolve({ stream: 'stdout', bytes: Buffer.from(values.map(v => JSON.stringify(v)).join('\n') + '\n') });
  const finish = () => { result.resolve(exit); close.resolve(); };
  const success = () => { frames([{ type: 'thread.started', thread_id: 'native-1' }, { type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } }]); finish(); };
  return { ...f, adapter, start, stdin, confirmation, entered, consumed, result, close, confirmed, frames, finish, success, cancel };
}
async function collect(handle: HarnessHandle, observe = (_event: unknown) => {}) {
  const events = []; for await (const event of handle.events) { observe(event); events.push(validateRuntimeEvent(event)); } return events;
}

describe('F09-T005 Codex single approved input (process-local evidence only)', () => {
  it('validates the public request before accessing limits or invoking trusted assembly', async () => {
    const f = transport();
    await expect(f.adapter.prepare({} as RuntimeExecutionRequest)).rejects.toMatchObject({ kind: 'validation' });
    expect(f.start).not.toHaveBeenCalled();
  });
  it.each(['completed', 'unknown'])('does not evict a retained %s execution when its scope is full', async mode => {
    const f = transport(1); const p = await f.adapter.prepare(f.request); const a = await f.adapter.start(p);
    if (mode === 'unknown') {
      f.start.mockRejectedValueOnce(Error('unknown launch outcome'));
      const result = expect(a.result).rejects.toMatchObject({ reason: 'harness_process_start_failed' });
      await expect(a.send()).rejects.toMatchObject({ reason: 'harness_process_start_failed' }); await result;
    } else {
      f.confirmation.resolve({ launchId: 'launch' }); await a.send(); f.success(); await a.result;
    }
    const next = structuredClone(f.request); next.invocationId = 'next'; next.executionVersion = 2;
    next.workAccess!.invocationId = 'next'; next.workAccess!.executionVersion = 2;
    f.currentRequest.mockResolvedValue(next);
    await expect(f.adapter.start(await f.adapter.prepare(next))).rejects.toMatchObject({ reason: 'codex_invocation_capacity' });
    f.currentRequest.mockResolvedValue(f.request);
    expect(await f.adapter.start(await f.adapter.prepare(f.request))).toBe(a);
    if (mode === 'unknown') await expect(a.send()).rejects.toMatchObject({ reason: 'harness_process_start_failed' });
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it('fences a running older version and prevents late success from becoming the current result', async () => {
    const f = transport(); const a = await f.adapter.start(await f.adapter.prepare(f.request));
    f.confirmation.resolve({ launchId: 'launch' }); await a.send();
    const next = structuredClone(f.request); next.invocationId = 'next'; next.executionVersion = 2;
    next.workAccess!.invocationId = 'next'; next.workAccess!.executionVersion = 2;
    f.currentRequest.mockResolvedValue(next);
    const b = await f.adapter.start(await f.adapter.prepare(next)); const settled = vi.fn(); void b.result.then(settled);
    f.success();
    expect(await a.result).toMatchObject({ terminal: 'failed', reason: 'codex_stale_execution' });
    await expect(f.adapter.start(await f.adapter.prepare(next))).resolves.toBe(b);
    expect(b.nativeSession?.providerSessionId).toBeNull(); expect(settled).not.toHaveBeenCalled();
    f.currentRequest.mockResolvedValue(f.request);
    const stale = await f.adapter.prepare(f.request);
    await expect(f.adapter.start(stale)).rejects.toMatchObject({ reason: 'codex_stale_execution' });
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it('prepares without execution, shares concurrent handles and sends stdin only after durable confirmation', async () => {
    const f = transport();
    const [p, q] = await Promise.all([f.adapter.prepare(f.request), f.adapter.prepare(f.request)]);
    const [a, b] = await Promise.all([f.adapter.start(p), f.adapter.start(q)]);
    expect(a).toBe(b); expect(f.start).not.toHaveBeenCalled();
    const observed = vi.fn(); const seen = collect(a, observed); const settled = vi.fn(); void a.result.then(settled);
    const one = a.send(), two = b.send();
    await f.entered.promise;
    expect(f.start).toHaveBeenCalledTimes(1); expect(f.stdin).toHaveLength(0); expect(settled).not.toHaveBeenCalled(); expect(observed).not.toHaveBeenCalled();
    const overlapping = await f.adapter.start(await f.adapter.prepare(f.request));
    expect(overlapping).toBe(a); const three = overlapping.send();
    f.confirmation.resolve({ launchId: 'launch' });
    const receipts = await Promise.all([one, two, three]); expect(receipts[0]).toBe(receipts[1]);
    expect(f.stdin.map(v => Buffer.from(v).toString())).toEqual([f.prompt]);
    f.success();
    const [events, outcome] = await Promise.all([seen, a.result]);
    expect(events.map(e => e.sequence)).toEqual([1, 2]);
    expect(outcome).toMatchObject({ terminal: 'completed', providerSessionId: 'native-1', lastEventSequence: 2 });
    expect(validateRuntimeExecutionResult(outcome)).toMatchObject({ usage: { inputTokens: 4, outputTokens: 2 } });
    expect(a.result).toBe(b.result); expect(settled).toHaveBeenCalledTimes(1);
    expect(await a.send()).toBe(receipts[0]); expect(f.start).toHaveBeenCalledTimes(1);
    await expect((a.send as (...args: unknown[]) => Promise<unknown>)('new input')).rejects.toMatchObject({ reason: 'codex_initial_input_only' });
    expect((await a.stopped).confirmed).toBe(false);
  });
  it('retains confirmation failure, emits no start event, and never retries an uncertain launch', async () => {
    const f = transport(); const p = await f.adapter.prepare(f.request); const a = await f.adapter.start(p);
    const events = collect(a); const result = expect(a.result).rejects.toMatchObject({ reason: 'codex_start_confirmation_failed' });
    const sent = expect(a.send()).rejects.toMatchObject({ reason: 'codex_start_confirmation_failed' });
    await f.entered.promise; f.confirmation.reject(Error('private secret'));
    await sent; await result;
    expect(await events).toEqual([]); expect(f.stdin).toEqual([]);
    const b = await f.adapter.start(await f.adapter.prepare(f.request)); expect(b).toBe(a);
    await expect(b.send()).rejects.toMatchObject({ reason: 'codex_start_confirmation_failed' });
    expect(f.start).toHaveBeenCalledTimes(1);
  });
  it.each(['prompt','strategy','cwd','policy','permissions','identity','executable','environment'])('rejects conflicting preparation without a second launch: %s', async mode => {
    const f = transport(); const a = await f.adapter.start(await f.adapter.prepare(f.request));
    const r = structuredClone(f.request);
    if (mode === 'prompt') r.prompt = { ...r.prompt, artifactId: 'other' };
    if (mode === 'strategy') { r.strategy.model = 'other'; r.workAccess!.strategy.model = 'other'; }
    if (mode === 'cwd') { r.cwd.root = 'managed-alias'; f.options.workspace.workspaceRoots['managed-alias'] = '/work'; }
    if (mode === 'policy') r.workAccess!.policyDigest = hash('other');
    if (mode === 'permissions') { r.permissions.grants = ['fs.read']; r.workAccess!.permissions.grants = ['fs.read']; }
    if (mode === 'identity') r.sessionId = 'other';
    if (mode === 'executable') f.options.executableIdentity = 'file:replaced';
    if (mode === 'environment') f.options.environmentPolicy.resolve = async () => '/different/temp';
    // start only accepts scope-owned preparation; even a lookalike snapshot is not authority.
    await expect(f.adapter.start({ request: r, capabilities: (await f.adapter.prepare(f.request)).capabilities })).rejects.toMatchObject({ kind: 'configuration' });
    // Preparation is independently validated, but may not rebind an admitted invocation.
    f.currentRequest.mockResolvedValue(r);
    const conflicting = await f.adapter.prepare(r);
    await expect(f.adapter.start(conflicting)).rejects.toMatchObject({ reason: 'codex_invocation_conflict' });
    expect(f.start).not.toHaveBeenCalled(); expect(a).toBeDefined();
  });
  it('reserves capacity without evicting completed or failed identities and fences older execution versions', async () => {
    const f = transport(1); const a = await f.adapter.start(await f.adapter.prepare(f.request));
    const r = structuredClone(f.request); r.invocationId = 'next'; r.workAccess!.invocationId = 'next';
    r.executionVersion = 2; r.workAccess!.executionVersion = 2;
    f.options.workspace.request = r; f.currentRequest.mockResolvedValue(r);
    await expect(f.adapter.start(await f.adapter.prepare(r))).rejects.toMatchObject({ reason: 'codex_invocation_capacity' });
    expect(f.start).not.toHaveBeenCalled(); expect(a).toBeDefined();
    const g = transport(); const old = await g.adapter.start(await g.adapter.prepare(g.request));
    const newer = structuredClone(g.request); newer.invocationId = 'new'; newer.workAccess!.invocationId = 'new'; newer.executionVersion = 2; newer.workAccess!.executionVersion = 2;
    // workspace authority belongs to an Attempt; this test changes only the verified current version.
    g.options.workspace.request = newer; g.options.workspace.identity.executionVersion = 2; g.currentRequest.mockResolvedValue(newer);
    const next = await g.adapter.prepare(newer); await g.adapter.start(next);
    await expect(old.send()).rejects.toMatchObject({ reason: 'codex_stale_execution' });
    expect(g.start).not.toHaveBeenCalled();
  });
  it('observes process result concurrently but waits for final output watermark', async () => {
    const f = transport(); const a = await f.adapter.start(await f.adapter.prepare(f.request));
    f.confirmation.resolve({ launchId: 'launch' }); await a.send();
    const seen = collect(a), settled = vi.fn(); void a.result.then(settled);
    f.result.resolve(exit);
    f.frames([{ type: 'thread.started', thread_id: 'native-1' }, { type: 'turn.completed' }]);
    await f.consumed.promise; expect(settled).not.toHaveBeenCalled();
    f.close.resolve(); expect((await a.result).lastEventSequence).toBe(2); expect(await seen).toHaveLength(2);
  });
  it('rejects native identity conflicts and ignores later success as a replacement outcome', async () => {
    const f = transport(); const a = await f.adapter.start(await f.adapter.prepare(f.request));
    f.confirmation.resolve({ launchId: 'launch' }); await a.send();
    const events = collect(a);
    f.frames([{ type: 'thread.started', thread_id: 'native-1' }, { type: 'thread.started', thread_id: 'foreign' }, { type: 'turn.completed' }]);
    f.finish();
    const result = await a.result;
    expect(result).toMatchObject({ terminal: 'failed', reason: 'codex_native_session_conflict', providerSessionId: 'native-1', lastEventSequence: 1 });
    expect(await events).toHaveLength(1); expect(await a.result).toBe(result);
  });
});
