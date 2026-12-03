import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { CodexRecoveryLease } from '../../../../packages/host/src/runtime/codex-recovery.js';
import { createCodexPreparation } from '../../../../packages/host/src/runtime/codex-preparation.js';
import type { CodexPreparationOptions } from '../../../../packages/host/src/runtime/codex-preparation.js';
import * as codexCapabilities from '../../../../packages/host/src/runtime/codex-capabilities.js';
import { createCodexAdapter } from '../../../../packages/host/src/runtime/index.js';
import { validateRuntimeExecutionRequest, validateRuntimeRecoveryRecording } from '../../../../packages/core/src/index.js';
import type { RuntimeExecutionRequest, CommandProcessPort } from '../../../../packages/core/src/index.js';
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

function recovery() {
  const f = fixture();
  const bytes = Buffer.from('immutable native archive fixture');
  const source = { schemaVersion: 1 as const, purpose: 'work' as const, kind: 'conversation' as const,
    sourceProjectId: 'project', sourceSessionId: 'previous-session', sourceTaskId: 'task', sourceAttemptId: 'previous-attempt',
    runtime: 'codex', provider: 'provider', model: 'model', providerSessionId: 'native-1', nativeArchiveRef: 'archive',
    nativeFormat: 'codex-rollout', nativeFormatVersion: '0.155.1', sourceDigest: hash(bytes.toString()) };
  f.request.recovery = { mode: 'required', kind: 'conversation', source };
  f.options.probe.capabilities.recovery.conversation = 'supported';
  f.verify.mockImplementation(async binding => ({ binding, hookLoaded: true, configurationIsolated: true, authenticationBound: true, recoveryBound: true }));
  const lease = { source, decision: { mode: 'resume' as const, kind: 'conversation' as const, reasons: [] },
    authority: { projectId: 'project', taskId: 'task', taskStatus: 'unfinished', previousAttemptId: 'previous-attempt', previousSessionId: 'previous-session' },
    stopped: 'confirmed', stopEvidenceVerified: true, workspaceAllowed: true, exclusive: true,
    writer: { sessionId: f.request.sessionId, invocationId: f.request.invocationId, executionVersion: 1, identity: f.request.identity, owner: f.request.owner },
    archive: { bytes, valid: true, sessionId: 'native-1', provider: 'provider', model: 'model', cliVersion: '0.155.1',
      format: 'codex-rollout', formatVersion: '0.155.1', entryCount: 2, lastEntryId: 'old-success', inheritedEventIds: ['old-success'],
      pendingToolOperations: 'none' as 'none' | 'unknown', usageScope: 'current_turn' as CodexRecoveryLease['archive']['usageScope'] }, assertCurrent: vi.fn(async () => {}) };
  const resolve = vi.fn(async () => lease);
  const options = { ...f.options, recovery: { resolve } };
  return { ...f, source, lease, resolve, options, build: () => createCodexPreparation(options) };
}
async function run(f: ReturnType<typeof recovery>, frames: unknown[]) {
  f.request.limits.maxOutputBytes = 16000; f.request.limits.maxEvents = 32;
  const start = vi.fn<CommandProcessPort['start']>(async (command, confirm) => {
    const identity = { launchId: 'launch', pid: 123, processGroupId: 123, startTime: 'os-start' };
    await confirm(identity);
    return { identity, output: (async function* () { yield { stream: 'stdout' as const, bytes: Buffer.from(frames.map(v => JSON.stringify(v)).join('\n') + '\n') }; })(),
      result: Promise.resolve({ exitCode: 0, signal: null, reason: null, outputBytes: 1, droppedOutputBytes: 0, stop: { confirmed: true } }),
      stopped: Promise.resolve({ confirmed: true }), cancel: async () => ({ accepted: true }),
      query: () => ({ identity, state: 'running', bufferedOutputBytes: 0 }) };
  });
  const adapter = createCodexAdapter({ preparation: () => f.options, process: { start }, maxExecutions: 1,
    inspectExecutable: async path => ({ path, identity: f.options.executableIdentity }), confirm: async id => ({ launchId: id.launchId }) });
  const h = await adapter.start(await adapter.prepare(f.request));
  const collect = (async () => { const events = []; for await (const e of h.events) events.push(e); return events; })();
  await h.send();
  return { h, result: await h.result, events: await collect, start };
}
const thread = { type: 'thread.started', thread_id: 'native-1' };
const oldSuccess = { type: 'turn.completed', event_id: 'old-success', usage: { input_tokens: 900, output_tokens: 800 } };
const newSuccess = { type: 'turn.completed', event_id: 'new-success', usage: { input_tokens: 4, output_tokens: 2 } };
describe('F09-T007 trusted Codex conversation resume (script evidence only)', () => {
  it('hands source/boundary to the existing recording channel and excludes inherited events and duplicate usage', async () => {
    const f = recovery(); const out = await run(f, [thread, oldSuccess, { type: 'item.completed', event_id: 'new-message', item: { type: 'agent_message', id: 'message' } }, newSuccess, newSuccess]);
    expect(out.result).toMatchObject({ terminal: 'completed', usage: { inputTokens: 4, outputTokens: 2, accounting: 'incremental' }, providerSessionId: 'native-1' });
    expect(out.events.map(e => e.sequence)).toEqual([1, 2, 3]);
    const record = validateRuntimeRecoveryRecording(await out.h.recoveryRecording);
    expect(record).toMatchObject({ requestedMode: 'required', source: f.source, decision: { mode: 'resume' }, nativeSourceWatermark: { entryCount: 2, lastEntryId: 'old-success' }, historicalUsage: 'excluded_unknown_scope', newEvents: { firstSequence: 1, scope: 'current_invocation' } });
    expect(out.h.nativeSession?.providerSessionId).toBe('native-1'); expect(f.request.identity).toMatchObject({ purpose: 'work', attemptId: 'attempt' });
  });
  it('rejects an archive with uncertain pending tool operations rather than replaying side effects', async () => {
    const f = recovery(); f.lease.archive.pendingToolOperations = 'unknown';
    await expect(f.build().prepare(f.request)).rejects.toMatchObject({ reason: 'codex_recovery_tool_state_unknown' });
  });
  it('cannot complete from historical success alone', async () => {
    const out = await run(recovery(), [thread, oldSuccess]);
    expect(out.result).toMatchObject({ terminal: 'failed', reason: 'codex_missing_terminal', usage: null });
  });
  it('keeps unverifiable usage unknown and rejects events without a verifiable incremental boundary', async () => {
    const f = recovery(); f.lease.archive.usageScope = 'unknown';
    const out = await run(f, [thread, newSuccess]);
    expect(out.result).toMatchObject({ terminal: 'completed', usage: { inputTokens: null, outputTokens: null, completeness: 'unknown', coverage: 'unknown' } });
    const missingId = await run(recovery(), [thread, { type: 'turn.completed', usage: newSuccess.usage }]);
    expect(missingId.result).toMatchObject({ terminal: 'failed', reason: 'codex_recovery_event_identity_missing' });
    const drift = await run(recovery(), [thread, { ...thread, thread_id: 'foreign' }, newSuccess]);
    expect(drift.result.terminal).toBe('failed');
  });
  it('publishes conversationResume as unverified and executionRecovery as unsupported', () => {
    expect(codexCapabilities).toHaveProperty('CODEX_RECOVERY_CAPABILITIES.capabilities.conversationResume.status', 'unverified');
    expect(codexCapabilities).toHaveProperty('CODEX_RECOVERY_CAPABILITIES.capabilities.executionRecovery.status', 'unsupported');
  });
  it.each(['version', 'format', 'corrupt', 'missing', 'digest', 'stop', 'stop-evidence', 'writer', 'workspace', 'model', 'provider', 'native', 'task', 'project', 'attempt', 'terminal-task', 'session', 'owner'])('rejects unsafe resume before launch: %s', async mode => {
    const f = recovery();
    if (mode === 'version') f.lease.archive.cliVersion = 'other';
    if (mode === 'format') f.lease.archive.formatVersion = 'other';
    if (mode === 'corrupt') f.lease.archive.valid = false;
    if (mode === 'missing') f.lease.archive.bytes = Buffer.alloc(0);
    if (mode === 'digest') f.lease.archive.bytes = Buffer.from('corrupt');
    if (mode === 'stop') f.lease.stopped = 'unknown';
    if (mode === 'stop-evidence') f.lease.stopEvidenceVerified = false;
    if (mode === 'writer') f.lease.exclusive = false;
    if (mode === 'workspace') f.lease.workspaceAllowed = false;
    if (mode === 'model') f.lease.archive.model = 'different';
    if (mode === 'provider') f.lease.archive.provider = 'different';
    if (mode === 'native') f.lease.archive.sessionId = 'different';
    if (mode === 'task') f.lease.authority.taskId = 'different';
    if (mode === 'project') f.lease.authority.projectId = 'different';
    if (mode === 'attempt') f.lease.authority.previousAttemptId = 'different';
    if (mode === 'terminal-task') f.lease.authority.taskStatus = 'completed';
    if (mode === 'session') f.source.sourceSessionId = f.request.sessionId;
    if (mode === 'owner') f.lease.writer.owner = { ...f.request.owner, hostInstanceId: 'different' };
    await expect(f.build().prepare(f.request)).rejects.toMatchObject({ kind: 'configuration' });
  });
  it('obeys Core new/auto/required decisions and never falls back with unknown stop', async () => {
    const f = recovery(); f.request.recovery = { mode: 'new' };
    const p = f.build(); expect((await p.command(await p.prepare(f.request), f.request)).argv).not.toContain('resume');
    expect(f.resolve).not.toHaveBeenCalled();
    const noSource = recovery(); noSource.request.recovery = { mode: 'auto', kind: 'conversation' };
    const n = noSource.build(); expect((await n.command(await n.prepare(noSource.request), noSource.request)).argv).not.toContain('resume');
    expect(noSource.resolve).not.toHaveBeenCalled();
    const auto = recovery(); auto.request.recovery = { mode: 'auto', kind: 'conversation', source: auto.source };
    Object.assign(auto.lease, { decision: { mode: 'new', reasons: ['resume_security_unavailable'] } });
    auto.lease.archive.valid = false; // Core explicitly allows a fresh session; archive is not opened.
    const a = auto.build(); const prepared = await a.prepare(auto.request);
    expect((await a.command(prepared, auto.request)).argv).not.toContain('resume');
    expect(a.recovery(prepared).recording.decision).toEqual({ mode: 'new', reasons: ['resume_security_unavailable'] });
    auto.lease.stopped = 'unknown'; await expect(auto.build().prepare(auto.request)).rejects.toMatchObject({ reason: 'codex_source_stop_unconfirmed' });
    const required = recovery(); Object.assign(required.lease, { decision: { mode: 'new', reasons: ['resume_security_unavailable'] } });
    await expect(required.build().prepare(required.request)).rejects.toMatchObject({ reason: 'codex_recovery_rejected' });
  });
  it('rejects checkpoint, absent sources, native configuration gaps and revoked writer authority', async () => {
    const cp = recovery(); cp.request.recovery = { mode: 'auto', kind: 'checkpoint' };
    await expect(cp.build().prepare(cp.request)).rejects.toMatchObject({ reason: 'codex_checkpoint_unsupported' });
    const missing = recovery(); missing.resolve.mockRejectedValue(Error('private /secret'));
    await expect(missing.build().prepare(missing.request)).rejects.toMatchObject({ reason: 'codex_recovery_source_unavailable' });
    const cfg = recovery(); cfg.verify.mockImplementation(async binding => ({ binding, hookLoaded: true, configurationIsolated: true, authenticationBound: true }));
    await expect(cfg.build().prepare(cfg.request)).rejects.toMatchObject({ reason: 'codex_native_not_verified' });
    const late = recovery(); const p = late.build(); const prepared = await p.prepare(late.request);
    late.lease.assertCurrent.mockRejectedValue(Error('private failure'));
    await expect(p.command(prepared, late.request)).rejects.toMatchObject({ reason: 'codex_recovery_authority_changed' });
  });
  it('rejects a duplicate event ID with different content', async () => {
    const out = await run(recovery(), [thread, newSuccess, { ...newSuccess, usage: { input_tokens: 99 } }]);
    expect(out.result).toMatchObject({ terminal: 'failed', reason: 'codex_recovery_event_identity_conflict' });
  });
  it('uses the explicit native ID and independently verifies resume security without changing business identity', async () => {
    const f = recovery(); const p = f.build(); const prepared = await p.prepare(f.request); const command = await p.command(prepared, f.request);
    expect(command.argv).toEqual(['/opt/codex', 'exec', 'resume', '--json', '--ignore-user-config', '--model', 'model', 'native-1', '-']);
    expect(command.cwd).toBe('/work/attempt'); expect(prepared.request).toEqual(f.request);
    expect(f.verify.mock.calls.at(-1)?.[0]).toMatchObject({ operation: 'resume', cwd: '/work/attempt' });
    expect(f.lease.assertCurrent).toHaveBeenCalled();
  });
});

it('does not grant cross-version native resume when the current CLI accepts new work', async () => {
 const f=recovery(); f.options.probe.version='0.172.0';
 await expect(f.build().prepare(f.request)).rejects.toMatchObject({ reason: 'codex_recovery_version_incompatible' });
 expect(f.verify).not.toHaveBeenCalled();
 f.lease.archive.cliVersion='0.172.0';
 await expect(f.build().prepare(f.request)).rejects.toMatchObject({ reason: 'codex_recovery_version_incompatible' });
});
