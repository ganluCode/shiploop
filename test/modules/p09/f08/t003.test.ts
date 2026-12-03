import { createHash } from 'node:crypto';
import * as publicCore from '../../../../packages/core/src/index.ts';
import { describe, expect, it, vi } from 'vitest';
import { createHarnessCommandController, decideHarnessCommand } from '../../../../packages/core/src/application/harness-commands.ts';
import type { HarnessCommand, HarnessCommandOptions } from '../../../../packages/core/src/application/harness-commands.ts';
import { RuntimeError } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';

const rule = { executable: '/usr/bin/sqlite3', executableIdentity: 'file:1', argv: ['business.db', 'select 1'], approval: false };
const policy = { policyDigest: 'a'.repeat(64), rules: [rule], protectedRoots: ['/core', '/repo/.git'] };
const command: HarnessCommand = { invocationId: 'invocation', commandId: 'one', tool: 'execute_command', cwd: '/work/attempt',
  executable: rule.executable, argv: [...rule.argv] };
function fixture() {
  // Identity is owned/validated by F-001; this test injects its execution-time callback.
  const request = { invocationId: 'invocation', workAccess: { policyDigest: policy.policyDigest } } as RuntimeExecutionRequest;
  const beforeTool = vi.fn(async () => ({ cwd: command.cwd, prompt: '', inputManifest: '', environment: {}, toolEnvironment: {} }));
  const inspectExecutable = vi.fn(async () => ({ path: rule.executable, identity: rule.executableIdentity }));
  const inspectPaths = vi.fn(async () => ['/work/attempt/business.db']);
  const approve = vi.fn<NonNullable<HarnessCommandOptions['approve']>>(async () => true);
  const run = vi.fn(async (c: Readonly<HarnessCommand>) => c.argv.join(' '));
  const options: HarnessCommandOptions = { request, cwd: command.cwd, policy: structuredClone(policy), beforeTool,
    inspectExecutable, inspectPaths, approve, timeoutMs: 1000 };
  return { options, beforeTool, inspectExecutable, inspectPaths, approve, run };
}
const denied = { kind: 'permission' };
describe('F-003 Core command authority', () => {
  it.each(['branch', 'cancel', 'stop', 'identity', 'revocation'])('registers command control with real F-001 checks: %s', async mode => {
    expect(typeof publicCore.createCommandControlledHarness).toBe('function');
    const ref = (purpose: string) => ({ projectId: 'project', artifactId: purpose, kind: 'execution-input', purpose, version: 1,
      contentHash: createHash('sha256').update('body').digest('hex'), sizeBytes: 4, locator: purpose, mediaType: 'text/plain', origin: { kind: 'artifact' } });
    const request = publicCore.validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
      owner: { principalId: 'owner', hostInstanceId: 'host' }, identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' },
      invocationId: 'invocation', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'),
      cwd: { root: 'managed-work', relativePath: 'attempt' }, permissions: { grants: [], isolation: 'trusted_project' },
      limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' },
      workAccess: { schemaVersion: 1, projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt', invocationId: 'invocation', executionVersion: 1,
        owner: { principalId: 'owner', hostInstanceId: 'host' }, strategy: { runtime: 'fake', provider: 'provider', model: 'model' },
        permissions: { grants: [], isolation: 'trusted_project' }, grantId: '11111111-1111-4111-8111-111111111111', policyDigest: policy.policyDigest,
        authentication: { status: 'ready', digest: policy.policyDigest, sourceRef: '11111111-1111-4111-8111-111111111111', kind: 'local_login' },
        resources: { digest: policy.policyDigest, entries: [] } } });
    const token = { binding: { id: 'binding', projectId: 'project', canonicalPath: '/repo', gitCommonDir: '/repo/.git', repoIdentity: 'repo',
      revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 }, authorizedRoot: '/work', canonicalPath: command.cwd, resourceKey: 'workspace:key' };
    const currentRequest = vi.fn(async () => request);
    const observed = { canonicalPath: command.cwd, gitCommonDir: '/repo/.git', repoIdentity: 'repo', branch: 'approved', directoryIdentity: { device: '1', inode: '2', birthtimeNs: '3' } };
    let tools!: ReturnType<typeof createHarnessCommandController>;
    const evidence = { schemaVersion: 1 as const, confirmed: true, checkedAtUtc: '2026-11-27T00:00:00.000Z', detail: null };
    const f = fixture();
    const bound = publicCore.createCommandControlledHarness({
      capabilities: { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unsupported', permissions: {},
        isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } },
      environmentNames: [], resolve: async () => ({ request, cwd: command.cwd, prompt: 'body', inputManifest: 'body', environment: {} }),
      workspace: { request, identity: { projectId: 'project', attemptId: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 },
        workspace: token, authority: { inspect: value => { if (value !== token) throw new Error('forged'); return token; }, verify: async () => token },
        workspaceRoots: { 'managed-work': '/work' }, expectedBranch: 'approved', inspect: async () => observed, currentRequest },
      commands: { policy, inspectExecutable: f.inspectExecutable, inspectPaths: f.inspectPaths, timeoutMs: 1000 },
      start: async (_prepared, _context, controller) => {
        tools = controller;
        return { send: async () => ({ accepted: true, reason: null }), cancel: async () => ({ accepted: true, reason: null }), stop: async () => evidence,
          stopped: Promise.resolve(evidence), result: new Promise(() => {}), usage: async () => null, events: { async *[Symbol.asyncIterator]() {} } };
      },
    });
    const prepared = await bound.adapter.prepare(request); const handle = await bound.adapter.start(prepared);
    await expect(tools.execute(command, f.run)).resolves.toBe('business.db select 1');
    if (mode === 'branch') observed.branch = 'drift';
    if (mode === 'cancel') await handle.cancel();
    if (mode === 'stop') await handle.stop();
    if (mode === 'identity') currentRequest.mockResolvedValue({ ...request, invocationId: 'old' });
    if (mode === 'revocation') currentRequest.mockRejectedValue(new Error('revoked'));
    await expect(tools.execute({ ...command, commandId: 'drift' }, f.run)).rejects.toMatchObject(denied);
    expect(f.run).toHaveBeenCalledTimes(1);
  });
  it('allows only exact executable identity and complete argv; business SQLite stays authorized', async () => {
    expect(decideHarnessCommand(policy, command, { path: rule.executable, identity: 'file:1' }, ['/work/attempt/business.db'])).toEqual(rule);
    const f = fixture();
    await expect(createHarnessCommandController(f.options).execute(command, f.run)).resolves.toBe('business.db select 1');
    expect(f.beforeTool).toHaveBeenCalledTimes(2); expect(f.inspectExecutable).toHaveBeenCalledTimes(2);
    expect(f.run).toHaveBeenCalledTimes(1);
  });
  it.each([
    { executable: '/usr/bin/sqlite3-evil' }, { executable: 'sqlite3' },
    { argv: [...rule.argv, '--extra'] }, { argv: ['--business.db', 'select 1'] },
    { executable: '/bin/sh', argv: ['-c', 'echo ok && rm -rf /work/attempt'] },
    { executable: '/usr/bin/env', argv: ['/usr/bin/sqlite3', ...rule.argv] },
    { argv: ['business.db', '| cat'] }, { argv: ['business.db', '> /tmp/output'] },
    { argv: ['business.db', '$(touch /tmp/x)'] },
  ])('denies prefix/argument/shell/wrapper variants: %j', async change => {
    const f = fixture(); await expect(createHarnessCommandController(f.options).execute({ ...command, ...change }, f.run)).rejects.toMatchObject(denied);
    expect(f.run).not.toHaveBeenCalled();
  });
  it.each(['/core/state.sqlite', '/core/state.sqlite-wal', '/repo/.git/config', '/work/attempt/../../core/state.sqlite'])(
    'denies protected operands even when an exact rule permits them: %s', async path => {
      const f = fixture(); f.inspectPaths.mockResolvedValue([path]);
      await expect(createHarnessCommandController(f.options).execute(command, f.run)).rejects.toMatchObject(denied);
      expect(f.run).not.toHaveBeenCalled();
    });
  it.each([
    ['/bin/rm', ['-rf', '/work/attempt']], ['/usr/bin/git', ['push', 'origin']],
    ['/usr/bin/git', ['-C', '/work/attempt', 'push']], ['/usr/bin/git', ['commit', '-m', 'x']],
    ['/usr/bin/git', ['worktree', 'remove', '/work/attempt']], ['/bin/bash', ['-c', 'true']],
  ])('protected operations override native allow: %s %j', async (executable, argv) => {
    const f = fixture(); const c = { ...command, executable, argv };
    const p = { ...policy, rules: [{ ...rule, executable, argv }] };
    expect(() => decideHarnessCommand(p, c, { path: executable, identity: 'file:1' }, [])).toThrowError(expect.objectContaining(denied));
  });
  it('freezes policy and command while approval is pending', async () => {
    const f = fixture(); const p = structuredClone(policy); p.rules[0].approval = true;
    const c = { ...command, argv: [...command.argv] }; const controller = createHarnessCommandController({ ...f.options, policy: p });
    f.approve.mockImplementation(async approved => {
      expect(Object.isFrozen(approved.argv)).toBe(true); c.argv[0] = '/core/state.sqlite'; p.rules[0].argv[0] = '/core/state.sqlite'; return true;
    });
    await expect(controller.execute(c, f.run)).resolves.toBe('business.db select 1');
    expect(f.approve).toHaveBeenCalledTimes(1);
  });
  it.each(['revoked', 'cwd', 'executable', 'paths'])('rechecks %s after approval', async drift => {
    const f = fixture(); const p = structuredClone(policy); p.rules[0].approval = true;
    f.approve.mockImplementation(async () => {
      if (drift === 'revoked') f.beforeTool.mockRejectedValue(new Error('secret'));
      if (drift === 'cwd') f.beforeTool.mockResolvedValue({ cwd: '/work/sibling', prompt: '', inputManifest: '', environment: {}, toolEnvironment: {} });
      if (drift === 'executable') f.inspectExecutable.mockResolvedValue({ path: rule.executable, identity: 'replaced' });
      if (drift === 'paths') f.inspectPaths.mockResolvedValue(['/core/state.sqlite']);
      return true;
    });
    await expect(createHarnessCommandController({ ...f.options, policy: p }).execute(command, f.run)).rejects.toMatchObject(denied);
    expect(f.run).not.toHaveBeenCalled();
  });
  it('consumes a decision once, including concurrent replay and foreign invocation', async () => {
    const f = fixture(); const controller = createHarnessCommandController(f.options);
    const results = await Promise.allSettled([controller.execute(command, f.run), controller.execute(command, f.run)]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']); expect(f.run).toHaveBeenCalledTimes(1);
    await expect(controller.execute({ ...command, commandId: 'new', invocationId: 'old' }, f.run)).rejects.toMatchObject(denied);
    await expect(controller.execute({ ...command, commandId: 'new', tool: 'unknown' }, f.run)).rejects.toMatchObject(denied);
    expect(f.run).toHaveBeenCalledTimes(1);
  });
  it.each(['cancel', 'disconnect', 'deny', 'throw', 'timeout'])('fails closed while approval waits: %s', async mode => {
    vi.useFakeTimers();
    try {
      const f = fixture(); const abort = new AbortController(); const p = structuredClone(policy); p.rules[0].approval = true;
      f.approve.mockImplementation(async () => {
        if (mode === 'cancel' || mode === 'disconnect') abort.abort();
        if (mode === 'deny') return false;
        if (mode === 'throw') throw new Error('secret');
        return new Promise<boolean>(() => {});
      });
      const result = createHarnessCommandController({ ...f.options, policy: p, signal: abort.signal }).execute(command, f.run);
      const check = expect(result).rejects.toMatchObject(denied);
      await vi.advanceTimersByTimeAsync(1001); await check; expect(f.run).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('discards late approval and requires a fresh decision for a new command', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(); const p = structuredClone(policy); p.rules[0].approval = true;
      let approveOld!: (allowed: boolean) => void;
      f.approve.mockImplementationOnce(() => new Promise<boolean>(resolve => { approveOld = resolve; }));
      const controller = createHarnessCommandController({ ...f.options, policy: p });
      const expired = expect(controller.execute(command, f.run)).rejects.toMatchObject(denied);
      await vi.advanceTimersByTimeAsync(1001); await expired;
      approveOld(true); await Promise.resolve(); expect(f.run).not.toHaveBeenCalled();
      f.approve.mockResolvedValue(false);
      await expect(controller.execute({ ...command, commandId: 'fresh' }, f.run)).rejects.toMatchObject(denied);
      expect(f.approve).toHaveBeenCalledTimes(2); expect(f.run).not.toHaveBeenCalled();
      await expect(controller.execute(command, f.run)).rejects.toMatchObject({ reason: 'command_decision_consumed' });
    } finally { vi.useRealTimers(); }
  });
  it('revalidates F-001 after final operand inspection, before any side effect', async () => {
    const f = fixture(); let inspections = 0;
    f.inspectPaths.mockImplementation(async () => {
      if (++inspections === 2) f.beforeTool.mockRejectedValue(new Error('revoked while inspecting'));
      return ['/work/attempt/business.db'];
    });
    await expect(createHarnessCommandController(f.options).execute(command, f.run)).rejects.toMatchObject(denied);
    expect(f.run).not.toHaveBeenCalled();
  });
  it('does not expose arbitrary checker RuntimeError reasons', async () => {
    const f = fixture(); f.inspectExecutable.mockRejectedValue(new RuntimeError('permission', 'secret-path-token'));
    await expect(createHarnessCommandController(f.options).execute(command, f.run)).rejects.toSatisfy((error: Error) =>
      error instanceof RuntimeError && error.kind === 'permission' && !String(error).includes('secret') && error.cause === undefined);
    expect(f.run).not.toHaveBeenCalled();
  });
  it('times out inspection and sanitizes exceptions without invoking the tool', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(); f.beforeTool.mockImplementation(() => new Promise(() => {}));
      const check = expect(createHarnessCommandController(f.options).execute(command, f.run)).rejects.toMatchObject(denied);
      await vi.advanceTimersByTimeAsync(1001); await check; expect(f.run).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
