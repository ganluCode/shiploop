import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createHarnessPreparation, createWorkspaceBoundHarness } from '../../../../packages/core/src/application/harness-preparation.ts';
import type { HarnessCapabilities } from '../../../../packages/core/src/ports/harness-runtime.ts';
import type { HarnessEnvironmentOptions } from '../../../../packages/core/src/application/harness-environment.ts';
const capabilities: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unsupported',
  permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
function fixture(cwd = '/work/attempt') {
  const ref = (purpose: string) => ({ projectId: 'project', artifactId: purpose, kind: 'execution-input', purpose, version: 1,
    contentHash: createHash('sha256').update('body').digest('hex'), sizeBytes: 4, locator: purpose, mediaType: 'text/plain', origin: { kind: 'artifact' } });
  const request = { schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
    owner: { principalId: 'owner', hostInstanceId: 'host' }, identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' },
    invocationId: 'invocation', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
    cwd: { root: 'managed-work', relativePath: 'attempt' }, permissions: { grants: [] as string[], isolation: 'trusted_project' },
    limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' } };
  const digest = 'a'.repeat(64);
  const workAccess = { schemaVersion: 1, projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt',
    invocationId: 'invocation', executionVersion: 1, owner: request.owner, strategy: request.strategy, permissions: request.permissions,
    grantId: '11111111-1111-4111-8111-111111111111', policyDigest: digest,
    authentication: { status: 'ready', digest, sourceRef: '11111111-1111-4111-8111-111111111111', kind: 'environment' },
    resources: { digest, entries: [] } };
  Object.assign(request, { workAccess });
  const binding = { id: 'binding', projectId: 'project', canonicalPath: '/source', gitCommonDir: '/source/.git', repoIdentity: 'repo',
    revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 };
  const token = Object.freeze({ binding, authorizedRoot: '/work', canonicalPath: '/work/attempt', resourceKey: 'workspace:key' });
  const inspect = vi.fn((value: unknown) => { if (value !== token) throw new Error('forged'); return token; });
  const authority = { inspect, verify: vi.fn(async () => token) };
  const observed = { canonicalPath: '/work/attempt', gitCommonDir: '/source/.git', repoIdentity: 'repo', branch: 'approved',
    directoryIdentity: { device: '1', inode: '2', birthtimeNs: '3' }, headCommit: 'initial', hasUncommittedChanges: false };
  const roots = { 'managed-work': '/work' };
  const current = vi.fn(async () => request);
  const check = vi.fn(async () => observed);
  const workspace = { request, identity: { projectId: 'project', attemptId: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 },
    workspace: token, authority, workspaceRoots: roots, expectedBranch: 'approved', inspect: check, currentRequest: current };
  const options = { capabilities, environmentNames: [], workspace,
    resolve: vi.fn(async (request: unknown) => ({ request, prompt: 'body', inputManifest: 'body', cwd, environment: {} })) };
  return { request, workAccess, binding, token, authority, observed, roots, current, check, options, workspace, preparation: createHarnessPreparation(options) };
}


const generalRef = '22222222-2222-4222-8222-222222222222';
const authRef = '33333333-3333-4333-8333-333333333333';
function isolated() {
  const f = fixture();
  const values: Record<string, string> = { [generalRef]: '/controlled/tmp', [authRef]: 'private-model-secret' };
  const authorization = { state: 'ready' as string, environmentRefs: [generalRef], authentication: {
    kind: 'environment' as 'environment' | 'local_login', sourceRef: f.workAccess.authentication.sourceRef, pluginId: null, environmentRefs: [authRef] } };
  const policy: { -readonly [K in keyof HarnessEnvironmentOptions]: K extends 'bindings' ? { -readonly [P in keyof HarnessEnvironmentOptions['bindings'][number]]: HarnessEnvironmentOptions['bindings'][number][P] }[] : HarnessEnvironmentOptions[K] } = { bindings: [
    { name: 'TMPDIR', reference: generalRef, target: 'shared' },
    { name: 'MODEL_TOKEN', reference: authRef, target: 'runtime', authentication: true },
  ], authorize: async () => authorization as Awaited<ReturnType<HarnessEnvironmentOptions['authorize']>>,
    resolve: async (_request, binding) => values[binding.reference] };
  return { ...f, values, authorization, policy, build: () => createHarnessPreparation({ ...f.options, environmentPolicy: policy }) };
}
describe('F08-T002 minimal private environments', () => {
  it('separates model credentials from tools and never serializes private values', async () => {
    const f = isolated(); const prep = f.build(); const p = await prep.prepare(f.request);
    const c = prep.context(p, f.request);
    expect(c.environment).toEqual({ TMPDIR: '/controlled/tmp', MODEL_TOKEN: 'private-model-secret' });
    expect(c.toolEnvironment).toEqual({ TMPDIR: '/controlled/tmp' });
    expect(JSON.stringify(p)).not.toContain('private-model-secret');
    expect(JSON.stringify(p)).not.toContain('/controlled/tmp');
    expect(JSON.stringify(p)).not.toContain(createHash('sha256').update('private-model-secret').digest('hex'));
  });
  it('snapshots configuration and resolved values; only new preparations see new values', async () => {
    const f = isolated(); const prep = f.build(); const p = await prep.prepare(f.request);
    f.values[authRef] = 'next-secret'; f.policy.bindings[0].name = 'HOME';
    expect(prep.context(p, f.request).environment.MODEL_TOKEN).toBe('private-model-secret');
    expect(Object.isFrozen(prep.context(p, f.request).toolEnvironment)).toBe(true);
    const next = await prep.prepare(f.request);
    expect(prep.context(next, f.request).environment).toEqual({ TMPDIR: '/controlled/tmp', MODEL_TOKEN: 'next-secret' });
  });
  it('uses a tool-only context at the actual workspace adapter callback', async () => {
    const f = isolated(); let tool!: () => Promise<any>; let launches = 0;
    const bound = createWorkspaceBoundHarness({ ...f.options, environmentPolicy: f.policy, start: async (_p, c, check) => {
      launches++; expect(c.environment.MODEL_TOKEN).toBe('private-model-secret'); tool = check;
      return { send: async () => ({ accepted: true, reason: null }), cancel: async () => ({ accepted: false, reason: null }),
        stop: async () => null, usage: async () => null, events: { async *[Symbol.asyncIterator]() {} },
        result: Promise.resolve(null), stopped: Promise.resolve(null) } as any;
    } });
    const p = await bound.adapter.prepare(f.request as any); await bound.adapter.start(p);
    expect((await tool()).environment).toEqual({ TMPDIR: '/controlled/tmp' });
    f.authorization.state = 'revoked';
    await expect(tool()).rejects.toMatchObject({ reason: 'preparation_environment_authorization_failed' });
    await expect(bound.adapter.start(p)).rejects.toMatchObject({ reason: 'preparation_handle_invalid' });
    expect(launches).toBe(1);
  });
  it.each(['SHIPLOOP_OWNER_TOKEN','SHIPLOOP_DATA_ROOT','DATABASE_URL','HTTP_PROXY','NODE_OPTIONS','DYLD_INSERT_LIBRARIES','AWS_SECRET_ACCESS_KEY'])(
    'rejects sensitive ordinary binding %s', name => {
      const f = isolated(); f.policy.bindings[0].name = name;
      expect(() => f.build()).toThrow('preparation_environment_configuration_invalid');
    });
  it('rejects credentials granted to tools or without matching authenticated source', async () => {
    const f = isolated(); f.policy.bindings[1].target = 'shared'; expect(() => f.build()).toThrow();
    const g = isolated(); g.authorization.authentication.sourceRef = generalRef;
    await expect(g.build().prepare(g.request)).rejects.toMatchObject({ reason: 'preparation_environment_authorization_failed' });
  });
  it.each(['bad-name','A\0B','', 'X'.repeat(129)])('rejects invalid name %s', name => {
    const f = isolated(); f.policy.bindings[0].name = name; expect(() => f.build()).toThrow();
  });
  it.each([undefined, 'value\0secret', 'x'.repeat(65537)])('fails closed for unavailable or invalid values', async value => {
    const f = isolated(); f.values[generalRef] = value as any;
    await expect(f.build().prepare(f.request)).rejects.toMatchObject({ reason: 'preparation_environment_invalid' });
  });
  it('rejects total size overflow', async () => {
    const f = isolated(); f.policy.bindings = Array.from({ length: 5 }, (_, i) => ({ name: `SAFE_${i}`, reference: generalRef, target: 'runtime' }));
    f.policy.bindings = [...f.policy.bindings, { name: 'MODEL_TOKEN', reference: authRef, target: 'runtime', authentication: true }];
    f.values[generalRef] = 'x'.repeat(65536);
    await expect(f.build().prepare(f.request)).rejects.toMatchObject({ reason: 'preparation_environment_invalid' });
  });
  it('rejects authentication references relabeled as ordinary tool variables', async () => {
    const f = isolated(); f.authorization.environmentRefs.push(authRef);
    f.policy.bindings = [{ name: 'SAFE', reference: authRef, target: 'tool' }, f.policy.bindings[1]];
    await expect(f.build().prepare(f.request)).rejects.toThrow('preparation_environment_authorization_failed');
  });
  it('rejects unapproved references and revocation during resolution', async () => {
    const f = isolated(); f.authorization.environmentRefs = [];
    await expect(f.build().prepare(f.request)).rejects.toThrow('preparation_environment_authorization_failed');
    const g = isolated(); g.policy.resolve = async (_r, b) => { g.authorization.state = 'revoked'; return g.values[b.reference]; };
    await expect(g.build().prepare(g.request)).rejects.toThrow('preparation_environment_authorization_failed');
  });
  it('sanitizes resolver and authorization exceptions', async () => {
    for (const source of ['resolve','authorize'] as const) {
      const f = isolated(); f.policy[source] = async () => { throw new Error('private-model-secret /host/core.sqlite'); };
      try { await f.build().prepare(f.request); throw new Error('expected rejection'); }
      catch (error) { expect(String(error)).not.toContain('private-model-secret'); expect(String(error)).not.toContain('/host');
        expect((error as Error).cause).toBeUndefined(); expect(String(error)).toContain('preparation_environment_'); }
    }
  });
  it('preserves local-login references without reading files or requiring environment credentials', async () => {
    const f = isolated(); f.workAccess.authentication.kind = 'local_login';
    f.authorization.authentication.kind = 'local_login'; f.authorization.authentication.environmentRefs = [];
    f.policy.bindings = [f.policy.bindings[0]];
    const prep = f.build(); const p = await prep.prepare(f.request);
    expect(prep.context(p, f.request).environment).toEqual({ TMPDIR: '/controlled/tmp' });
  });
  it('rejects partially resolved authentication references', async () => {
    const f = isolated();
    f.authorization.authentication.environmentRefs.push('44444444-4444-4444-8444-444444444444');
    await expect(f.build().prepare(f.request)).rejects.toMatchObject({ reason: 'preparation_environment_authorization_failed' });
  });
  it('rejects missing authenticated environment before resolution', async () => {
    const f = isolated(); f.policy.bindings = [f.policy.bindings[0]];
    await expect(f.build().prepare(f.request)).rejects.toThrow('preparation_environment_authorization_failed');
  });
  it('rejects workspace environments that bypass reference and authentication authorization', async () => {
    const f = fixture();
    expect(() => createHarnessPreparation({ ...f.options, environmentNames: ['MODEL_TOKEN'],
      resolve: async request => ({ request, prompt: 'body', inputManifest: 'body', cwd: '/work/attempt', environment: { MODEL_TOKEN: 'legacy-secret' } })
    })).toThrow('preparation_environment_configuration_invalid');
    await expect(f.preparation.prepare(f.request)).rejects.toMatchObject({ reason: 'preparation_environment_authorization_failed' });
  });
});
