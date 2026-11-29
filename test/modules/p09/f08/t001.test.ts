import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createHarnessPreparation, createWorkspaceBoundHarness } from '../../../../packages/core/src/application/harness-preparation.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { createWorkspaceBoundHarness as publicEntry } from '../../../../packages/core/src/index.ts';
import type { HarnessPrivateContext } from '../../../../packages/core/src/application/harness-preparation.ts';
import type { HarnessCapabilities, HarnessPreparedExecution } from '../../../../packages/core/src/ports/harness-runtime.ts';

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
    authentication: { status: 'ready', digest, sourceRef: '11111111-1111-4111-8111-111111111111', kind: 'local_login' },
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

describe('F-001 exact Harness workspace binding', () => {
  it('wires the public adapter entry to prepare/start/send and tool checks', async () => {
    expect(publicEntry).toBe(createWorkspaceBoundHarness);
    const f = fixture();
    const send = vi.fn(async () => ({ accepted: true, reason: null }));
    let beforeTool!: () => Promise<unknown>;
    const launch = vi.fn(async (_prepared: HarnessPreparedExecution, context: Readonly<HarnessPrivateContext>, check: () => Promise<Readonly<HarnessPrivateContext>>) => {
      expect(context.cwd).toBe('/work/attempt'); beforeTool = check;
      const handle = { send, cancel: async () => ({ accepted: false, reason: null }), stop: async () => evidence,
        stopped: Promise.resolve(evidence), result: Promise.resolve(result), usage: async () => null,
        events: { async *[Symbol.asyncIterator]() {} } };
      Object.defineProperty(handle, 'cancel', { enumerable: false, value: handle.cancel });
      return handle;
    });
    const evidence = { schemaVersion: 1 as const, confirmed: true, checkedAtUtc: '2026-11-27T00:00:00.000Z', detail: null };
    const result = { schemaVersion: 1 as const, terminal: 'completed' as const, reason: null, exitCode: 0, signal: null,
      durationMs: 1, usage: null, lastEventSequence: null };
    const bound = publicEntry({ ...f.options, start: launch });
    const p = await bound.adapter.prepare(validateRuntimeExecutionRequest(f.request));
    expect(launch).not.toHaveBeenCalled();
    const [h, again] = await Promise.all([bound.adapter.start(p), bound.adapter.start(p)]);
    expect(h).toBe(again); expect(launch).toHaveBeenCalledTimes(1);
    expect(typeof h.cancel).toBe('function');
    await expect(h.cancel()).resolves.toEqual({ accepted: false, reason: null });
    await expect(beforeTool()).resolves.toMatchObject({ cwd: '/work/attempt' });
    f.observed.branch = 'unauthorized';
    await expect(h.send()).rejects.toMatchObject({ reason: 'preparation_branch_drift' });
    expect(send).not.toHaveBeenCalled();
    await expect(beforeTool()).rejects.toMatchObject({ reason: 'preparation_handle_invalid' });
    const g = fixture(); const blocked = publicEntry({ ...g.options, start: launch });
    const q = await blocked.adapter.prepare(validateRuntimeExecutionRequest(g.request)); g.observed.directoryIdentity.inode = 'new';
    await expect(blocked.adapter.start(q)).rejects.toMatchObject({ reason: 'preparation_directory_drift' });
    expect(launch).toHaveBeenCalledTimes(1);
  });
  it('snapshots resolver cwd before awaiting the post-resolution guard', async () => {
    const f = fixture(); const resolved = { request: f.request, prompt: 'body', inputManifest: 'body', cwd: '/work/attempt', environment: {} };
    f.options.resolve.mockResolvedValue(resolved);
    let n = 0;
    f.check.mockImplementation(async () => { if (++n === 2) resolved.cwd = '/work/sibling'; return f.observed; });
    const p = await f.preparation.prepare(f.request);
    expect(f.preparation.context(p, f.request).cwd).toBe('/work/attempt');
  });
  it('binds the approved policy digest and rejects changed permissions evidence', async () => {
    const f = fixture(); const p = await f.preparation.prepare(f.request);
    expect(p.request.workAccess?.policyDigest).toBe('a'.repeat(64));
    f.workAccess.policyDigest = 'b'.repeat(64);
    await expect(f.preparation.revalidate(p, p.request)).rejects.toMatchObject({ reason: 'preparation_authorization_drift' });
    expect(p.request.workAccess?.policyDigest).toBe('a'.repeat(64));
  });
  it('rejects a legal sibling instead of accepting any absolute resolved cwd', async () => {
    const f = fixture('/work/sibling');
    await expect(f.preparation.prepare(f.request)).rejects.toMatchObject({ kind: 'permission', reason: 'preparation_workspace_drift' });
  });
  it('accepts valid binding and keeps source edits, untracked work and changed HEAD', async () => {
    const f = fixture(); const p = await f.preparation.prepare(f.request);
    f.observed.hasUncommittedChanges = true; f.observed.headCommit = 'new-commit';
    expect((await f.preparation.revalidate(p, f.request)).cwd).toBe('/work/attempt');
    expect(f.authority.verify).toHaveBeenCalled(); expect(f.check).toHaveBeenCalledTimes(3);
  });
  it.each(['canonicalPath', 'gitCommonDir', 'repoIdentity', 'branch', 'directoryIdentity'] as const)('rejects %s drift and invalidates the handle', async key => {
    const f = fixture(); const p = await f.preparation.prepare(f.request);
    if (key === 'directoryIdentity') f.observed.directoryIdentity.inode = 'replacement'; else f.observed[key] = 'other';
    await expect(f.preparation.revalidate(p, f.request)).rejects.toMatchObject({ kind: 'permission' });
    await expect(f.preparation.revalidate(p, f.request)).rejects.toMatchObject({ reason: 'preparation_handle_invalid' });
  });
  it('rejects directory replacement while resolving inputs', async () => {
    const f = fixture();
    f.options.resolve.mockImplementation(async request => {
      f.observed.directoryIdentity.inode = 'replacement';
      return { request, prompt: 'body', inputManifest: 'body', cwd: '/work/attempt', environment: {} };
    });
    await expect(f.preparation.prepare(f.request)).rejects.toMatchObject({ reason: 'preparation_directory_drift' });
  });
  it('rejects a symlink alias and an authorized adjacent worktree in the path mapping', async () => {
    for (const path of ['/work/alias', '/work/sibling']) {
      const f = fixture(); f.roots['managed-work'] = path;
      expect(() => createHarnessPreparation(f.options)).toThrow('preparation_workspace_invalid');
    }
  });
  it('isolates original request, roots, permissions and inspector result objects', async () => {
    const f = fixture(); const original = structuredClone(f.request); const p = await f.preparation.prepare(f.request);
    f.request.permissions.grants.push('unknown'); f.roots['managed-work'] = '/work/sibling'; f.workspace.expectedBranch = 'evil';
    f.current.mockResolvedValue(original);
    expect((await f.preparation.revalidate(p, original)).cwd).toBe('/work/attempt');
    expect(p.request).toEqual(original); expect(Object.isFrozen(p.request.permissions.grants)).toBe(true);
    expect(JSON.stringify(p)).not.toContain('/source');
  });
  it.each(['projectId', 'featureId', 'sessionId', 'invocationId', 'executionVersion', 'runId', 'taskId', 'attemptId', 'permissions'])(
    'rejects current authorization drift in %s', async key => {
      const f = fixture(); const p = await f.preparation.prepare(f.request); const current = structuredClone(f.request);
      if (key === 'executionVersion') current.executionVersion++;
      else if (key === 'permissions') current.permissions.grants.push('unknown');
      else if (key === 'runId' || key === 'taskId' || key === 'attemptId') current.identity[key] = 'other';
      else current[key as 'projectId'] = 'other';
      f.current.mockResolvedValue(current);
      await expect(f.preparation.revalidate(p, f.request)).rejects.toMatchObject({ reason: 'preparation_authorization_drift' });
    });
  it('rejects expired authorization and sanitizes checker failures', async () => {
    const f = fixture(); const p = await f.preparation.prepare(f.request);
    f.current.mockRejectedValue(new Error('secret database path'));
    await expect(f.preparation.revalidate(p, f.request)).rejects.toSatisfy((error: Error & { reason: string }) =>
      error.reason === 'preparation_authorization_drift' && error.cause === undefined && !String(error).includes('secret'));
    const g = fixture(); g.check.mockRejectedValue(new Error('secret path'));
    await expect(g.preparation.prepare(g.request)).rejects.toSatisfy((error: Error & { reason: string }) =>
      error.reason === 'preparation_workspace_check_failed' && error.cause === undefined && !String(error).includes('secret'));
  });
  it('rejects cross-project workspace and resource identity, forged and stale tokens', async () => {
    for (const mode of ['project', 'resource', 'token']) {
      const f = fixture();
      if (mode === 'project') f.binding.projectId = 'other';
      if (mode === 'resource') f.workspace.identity.attemptId = 'other';
      if (mode === 'token') f.workspace.workspace = { ...f.token };
      expect(() => createHarnessPreparation(f.options)).toThrow();
    }
    const f = fixture(); const p = await f.preparation.prepare(f.request);
    await expect(f.preparation.revalidate({ ...p }, f.request)).rejects.toMatchObject({ reason: 'preparation_handle_invalid' });
    f.preparation.invalidate(p);
    await expect(f.preparation.revalidate(p, f.request)).rejects.toMatchObject({ reason: 'preparation_handle_invalid' });
  });
  it('retains strict schema and permission capability validation', async () => {
    for (const change of ['path', 'field', 'permission', 'version']) {
      const f = fixture();
      if (change === 'path') f.request.cwd.relativePath = '../sibling';
      if (change === 'field') Object.assign(f.request, { unknown: true });
      if (change === 'permission') f.request.permissions.grants.push('unknown');
      if (change === 'version') f.request.schemaVersion = 999;
      await expect(Promise.resolve().then(() => createHarnessPreparation(f.options).prepare(f.request))).rejects.toThrow();
      expect(f.options.resolve).not.toHaveBeenCalled();
    }
  });
});
