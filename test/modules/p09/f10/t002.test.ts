import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createHarnessPreparation } from '../../../../packages/core/src/application/harness-preparation.ts';
import { createHarnessProcessLauncher } from '../../../../packages/core/src/adapters/process/harness-process.ts';
import type { HarnessCapabilities } from '../../../../packages/core/src/ports/harness-runtime.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';

const capabilities: HarnessCapabilities = {
  initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unverified',
  permissions: {}, isolation: { trusted_project: 'supported' },
  recovery: { conversation: 'unsupported', checkpoint: 'unsupported' },
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function fixture() {
  const prompt = 'approved prompt with spaces & shell-like $(secret)';
  const inputManifest = '{"projectRules":"approved\u0000?"}'.replace('\\u0000', '');
  const ref = (purpose: string, value: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`,
    kind: 'execution-input', purpose, version: 1, contentHash: digest(value), sizeBytes: Buffer.byteLength(value),
    locator: `execution-inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' as const } });
  const request: RuntimeExecutionRequest = {
    schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1,
    owner: { principalId: 'owner-1', hostInstanceId: 'host-1' },
    identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1',
    strategy: { runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet' },
    prompt: ref('prompt', prompt), inputManifest: ref('manifest', inputManifest),
    cwd: { root: 'managed-work', relativePath: 'attempt with spaces/[safe]' },
    permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 10_000, maxEvents: 20, maxOutputBytes: 10_000 }, recovery: { mode: 'new' },
    workAccess: {
      schemaVersion: 1, projectId: 'project-1', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1',
      invocationId: 'invocation-1', executionVersion: 1, owner: { principalId: 'owner-1', hostInstanceId: 'host-1' },
      strategy: { runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet' },
      permissions: { grants: [], isolation: 'trusted_project' }, grantId: '11111111-1111-4111-8111-111111111111',
      policyDigest: 'a'.repeat(64), authentication: { status: 'ready', digest: 'b'.repeat(64),
        sourceRef: '22222222-2222-4222-8222-222222222222', kind: 'local_login' }, resources: { digest: 'c'.repeat(64), entries: [] },
    },
  };
  const resolve = vi.fn(async (value: RuntimeExecutionRequest) => ({ request: value, prompt, inputManifest,
    cwd: '/approved/worktree/attempt with spaces/[safe]', environment: { LANG: 'C.UTF-8', CLAUDE_SETTINGS: 'approved-settings' } }));
  return { request, prompt, inputManifest, resolve };
}

describe('P09-10 F-002 Claude startup input binding', () => {
  it('resolves immutable prompt and project rules without placing bodies or secrets in the prepared input', async () => {
    const f = fixture();
    const preparation = createHarnessPreparation({ capabilities, environmentNames: ['LANG', 'CLAUDE_SETTINGS'], resolve: f.resolve });
    const prepared = await preparation.prepare(f.request);
    const context = preparation.context(prepared, f.request);

    expect(context.prompt).toBe(f.prompt);
    expect(context.inputManifest).toBe(f.inputManifest);
    expect(context.cwd).toBe('/approved/worktree/attempt with spaces/[safe]');
    expect(context.environment).toEqual({ LANG: 'C.UTF-8', CLAUDE_SETTINGS: 'approved-settings' });
    expect(JSON.stringify(prepared)).not.toContain(f.prompt);
    expect(JSON.stringify(prepared)).not.toContain('approved-settings');
    expect(f.resolve).toHaveBeenCalledTimes(1);
  });

  it('rejects missing, replaced, cross-project and traversal input before the resolver is used', async () => {
    const cases = [
      (f: ReturnType<typeof fixture>) => { (f.request as any).prompt.sizeBytes = 0; },
      (f: ReturnType<typeof fixture>) => { (f.request as any).prompt.contentHash = 'd'.repeat(64); },
      (f: ReturnType<typeof fixture>) => { (f.request as any).inputManifest.projectId = 'other-project'; },
      (f: ReturnType<typeof fixture>) => { (f.request as any).cwd.relativePath = '../outside'; },
    ];
    for (const mutate of cases) {
      const f = fixture(); mutate(f);
      const preparation = createHarnessPreparation({ capabilities, environmentNames: ['LANG', 'CLAUDE_SETTINGS'], resolve: f.resolve });
      await expect(preparation.prepare(f.request)).rejects.toThrow();
    }
  });

  it('rejects resolver substitution and prepared identity drift before delivery', async () => {
    const f = fixture();
    const preparation = createHarnessPreparation({ capabilities, environmentNames: ['LANG', 'CLAUDE_SETTINGS'], resolve: f.resolve });
    const prepared = await preparation.prepare(f.request);
    const changed = structuredClone(f.request);
    (changed as any).strategy.model = 'different-model';
    expect(() => preparation.context(prepared, changed)).toThrow('preparation_identity_drift');

    const bad = fixture();
    bad.resolve.mockImplementation((async (value: RuntimeExecutionRequest) => ({ ...await f.resolve(value), prompt: 'replaced body' })) as any);
    await expect(createHarnessPreparation({ capabilities, environmentNames: ['LANG', 'CLAUDE_SETTINGS'], resolve: bad.resolve }).prepare(bad.request))
      .rejects.toThrow('preparation_input_corrupt');
  });

  it('maps the approved context to stdin, fixed cwd and explicit environment through argv without shell expansion', async () => {
    const f = fixture();
    const preparation = createHarnessPreparation({ capabilities, environmentNames: ['LANG', 'CLAUDE_SETTINGS'], resolve: f.resolve });
    const prepared = await preparation.prepare(f.request);
    const context = preparation.context(prepared, f.request);
    const seen: { request?: unknown; confirm?: unknown } = {};
    const processPort = { start: vi.fn(async (request: any, confirm: unknown) => {
      seen.request = request; seen.confirm = confirm;
      return {
        identity: { launchId: 'launch-1', pid: 1, processGroupId: 1, startTime: 'start-1' },
        output: { async *[Symbol.asyncIterator]() {} }, result: Promise.resolve({}), stopped: Promise.resolve({ confirmed: true }),
        query: () => ({ identity: { launchId: 'launch-1', pid: 1, processGroupId: 1, startTime: 'start-1' }, state: 'running', bufferedOutputBytes: 0 }),
        cancel: async () => ({ accepted: true }),
      };
    }) };
    const launcher = createHarnessProcessLauncher({ process: processPort as any, argv: ['/opt/claude code/claude', '--print', '--input-format', 'stream-json'],
      executableIdentity: 'sha256:claude', inspectExecutable: async path => ({ path, identity: 'sha256:claude' }), confirm: async identity => ({ launchId: identity.launchId }) });
    const stdin = Buffer.from(JSON.stringify({ prompt: context.prompt, projectRules: context.inputManifest }));
    const handle = await launcher.start({ context, deadline: Date.now() + 10_000, commandTimeoutMs: 5_000, maxOutputBytes: 1_000, onOutput: async () => {}, stdin });

    const launched = seen.request as { argv: readonly string[]; cwd: string; environment: Readonly<Record<string, string>>;
      stdin?: Uint8Array; maxInputBytes: number; maxOutputBytes: number };
    expect(launched.argv).toEqual(['/opt/claude code/claude', '--print', '--input-format', 'stream-json']);
    expect(launched.cwd).toBe(context.cwd);
    expect(launched.environment).toEqual(context.environment);
    expect(Array.from(launched.stdin ?? [])).toEqual(Array.from(stdin));
    expect(launched.maxInputBytes).toBe(65_536);
    expect(launched.maxOutputBytes).toBe(1_000);
    expect(JSON.stringify(seen.request)).not.toContain('owner-1');
    expect(JSON.stringify(seen.request)).not.toContain('core.sqlite');
    expect(handle.identity.launchId).toBe('launch-1');
    expect(processPort.start).toHaveBeenCalledTimes(1);
  });

  it('does not expose undeclared environment values and rejects sensitive names', async () => {
    const f = fixture();
    f.resolve.mockImplementation(async value => ({ request: value, prompt: f.prompt, inputManifest: f.inputManifest,
      cwd: '/approved/worktree/attempt with spaces/[safe]', environment: { LANG: 'C.UTF-8', CLAUDE_SETTINGS: 'settings', SECRET_TOKEN: 'private-secret' } }));
    const preparation = createHarnessPreparation({ capabilities, environmentNames: ['LANG', 'CLAUDE_SETTINGS'], resolve: f.resolve });
    await expect(preparation.prepare(f.request)).rejects.toThrow('preparation_environment_invalid');
    expect(() => createHarnessPreparation({ capabilities, environmentNames: ['DATABASE_URL'], resolve: f.resolve })).toThrow();
  });
});
