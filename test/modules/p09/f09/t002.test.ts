import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createCodexPreparation } from '../../../../packages/host/src/runtime/codex-preparation.js';
import type { CodexPreparationOptions } from '../../../../packages/host/src/runtime/codex-preparation.js';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.js';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.js';

type Mutable<T> = T extends (...args: any[]) => any ? T : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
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

describe('F09-T002 controlled Codex preparation (in-memory evidence only)', () => {
  it('keeps prompt private and returns bounded explicit argv/stdin without shell or ambient environment', async () => {
    const f = fixture(); const prep = f.build(); const p = await prep.prepare(f.request);
    expect(JSON.stringify(p)).not.toContain(f.prompt);
    expect(JSON.stringify(p)).not.toContain('/private/temp');
    const command = await prep.command(p, f.request);
    expect(command.argv).toEqual(['/opt/codex', 'exec', '--json', '--ignore-user-config', '--sandbox', 'workspace-write', '--model', 'model', '-C', '/work/attempt', '-']);
    expect(Buffer.from(command.stdin!).toString()).toBe(f.prompt);
    expect(command.environment).toEqual({ TMPDIR: '/private/temp' });
    expect(command.cwd).toBe('/work/attempt'); expect(command.timeoutMs).toBe(1000); expect(command.maxOutputBytes).toBe(1000);
    expect(Object.hasOwn(command, 'shell')).toBe(false); expect(Object.isFrozen(command.argv)).toBe(true);
    expect(f.verify.mock.calls[0][0].security.policyDigest).toBe(f.request.workAccess!.policyDigest);
    expect(f.verify.mock.calls[0][0].authentication).toEqual(f.request.workAccess!.authentication);
    command.stdin![0] = 0;
    expect(Buffer.from((await prep.command(p, f.request)).stdin!).toString()).toBe(f.prompt);
  });
  it.each(['cwd','canonical','directory','branch','authority','revoked'])('rejects workspace or authority drift before launch: %s', async mode => {
    const f = fixture(); const prep = f.build(); const p = await prep.prepare(f.request);
    if (mode === 'cwd') f.resolve.mockResolvedValue({ request: f.request, cwd: '/work/sibling', prompt: f.prompt, inputManifest: '{}', environment: {} });
    if (mode === 'canonical') f.observed.canonicalPath = '/work/symlink-target';
    if (mode === 'directory') f.observed.directoryIdentity.inode = '99';
    if (mode === 'branch') f.observed.branch = 'foreign';
    if (mode === 'authority') f.verifyWorkspace.mockRejectedValue(Error('revoked'));
    if (mode === 'revoked') f.currentRequest.mockRejectedValue(Error('secret /core/db'));
    if (mode === 'cwd') await expect(prep.prepare(f.request)).rejects.toMatchObject({ kind: 'permission' });
    else await expect(prep.command(p, f.request)).rejects.toMatchObject({ kind: 'permission' });
  });
  it.each(['body','size','digest','read','identity','cross-project','oversize'])('rejects invalid immutable input: %s', async mode => {
    const f = fixture();
    if (mode === 'body') f.resolve.mockResolvedValue({ request: f.request, cwd: '/work/attempt', prompt: 'changed', inputManifest: '{}', environment: {} });
    if (mode === 'size') f.request.prompt = { ...f.request.prompt, sizeBytes: 1 };
    if (mode === 'digest') f.request.prompt = { ...f.request.prompt, contentHash: '0'.repeat(64) };
    if (mode === 'read') f.resolve.mockRejectedValue(Error('private-secret /host/core.sqlite'));
    if (mode === 'identity') f.resolve.mockImplementation(async () => ({ request: { ...f.request, sessionId: 'foreign' }, cwd: '/work/attempt', prompt: f.prompt, inputManifest: '{}', environment: {} }));
    if (mode === 'cross-project') f.request.prompt = { ...f.request.prompt, projectId: 'foreign' };
    if (mode === 'oversize') f.request.prompt = { ...f.request.prompt, sizeBytes: 1048577 };
    await expect(f.build().prepare(f.request)).rejects.toSatisfy((e: Error) => !String(e).includes('/host') && !String(e).includes('private-secret'));
  });
  it.each(['hook','isolation','auth','binding','throw'])('fails closed on missing native enforcement/configuration evidence: %s', async mode => {
    const f = fixture();
    f.verify.mockImplementation(async binding => {
      if (mode === 'throw') throw Error('secret');
      return { binding: mode === 'binding' ? { ...binding, executable: '/foreign' } : binding,
        hookLoaded: mode !== 'hook', configurationIsolated: mode !== 'isolation', authenticationBound: mode !== 'auth' };
    });
    await expect(f.build().prepare(f.request)).rejects.toMatchObject({ kind: 'permission', reason: 'codex_native_not_verified' });
  });
  it('requires actual command interception, rejects unsupported isolation and recovery instead of bypass flags', async () => {
    const f = fixture(); f.options.native.capabilities.commandInterception = false;
    await expect(f.build().prepare(f.request)).rejects.toMatchObject({ kind: 'permission' });
    const g = fixture(); g.request.permissions = { grants: [], isolation: 'danger-full-access' };
    await expect(async () => g.build().prepare(g.request)).rejects.toThrow();
    const h = fixture(); h.request.recovery = { mode: 'conversation', source: {} } as never;
    await expect(async () => h.build().prepare(h.request)).rejects.toThrow();
  });
  it('invalidates prepared authority after a late native failure or foreign handle', async () => {
    const f = fixture(); const prep = f.build(); const p = await prep.prepare(f.request);
    f.verify.mockRejectedValue(Error('secret'));
    await expect(prep.command(p, f.request)).rejects.toThrow('codex_native_not_verified');
    await expect(prep.command(p, f.request)).rejects.toThrow('preparation_handle_invalid');
    await expect(f.build().command(p, f.request)).rejects.toThrow('preparation_handle_invalid');
  });
  it('freezes executable/probe settings and rejects ambient or unauthorized environment mapping', async () => {
    const f = fixture(); const prep = f.build(); f.options.executable = '/bin/sh';
    const p = await prep.prepare(f.request); expect((await prep.command(p, f.request)).argv[0]).toBe('/opt/codex');
    const g = fixture(); g.options.environmentPolicy.bindings = [{ name: 'SHIPLOOP_OWNER_TOKEN', reference: refId, target: 'runtime' }];
    expect(g.build).toThrow();
    const h = fixture(); h.options.environmentPolicy.authorize = async () => { throw Error('revoked'); };
    await expect(h.build().prepare(h.request)).rejects.toThrow('preparation_environment_authorization_failed');
  });
  it('rechecks authority after asynchronous native inspection', async () => {
    const f = fixture(); const prep = f.build(); const p = await prep.prepare(f.request);
    f.verify.mockImplementation(async binding => { f.currentRequest.mockRejectedValue(Error('revoked'));
      return { binding, hookLoaded: true, configurationIsolated: true, authenticationBound: true }; });
    await expect(prep.command(p, f.request)).rejects.toMatchObject({ kind: 'permission' });
  });
  it('rejects stdin plus launch metadata above the existing process input bound', async () => {
    const f = fixture(); const big = 'x'.repeat(65500);
    f.request.prompt = { ...f.request.prompt, sizeBytes: big.length, contentHash: hash(big) };
    f.resolve.mockImplementation(async request => ({ request, cwd: '/work/attempt', prompt: big, inputManifest: '{}', environment: {} }));
    await expect(f.build().prepare(f.request)).rejects.toThrow('codex_process_input_limit');
  });
});

it('binds the actual supported CLI version into preparation and recovery recording', async () => {
 const f=fixture(); f.options.probe.version='0.172.0';
 const prep=f.build(); const p=await prep.prepare(f.request);
 expect(f.verify.mock.calls[0][0].version).toBe('0.172.0');
 expect(prep.recovery(p).recording.sdkVersion).toBe('0.172.0');
 const cmd=await prep.command(p,f.request);
 expect(cmd.argv).toContain('--ignore-user-config');
 expect(cmd.argv).toContain('--ignore-rules');
 expect(cmd.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
});
