import { describe, expect, it, vi } from 'vitest';
import { createHarnessCommandController } from '../../../../packages/core/src/application/harness-commands.ts';
import { createClaudePreToolUse } from '../../../../packages/host/src/runtime/claude-pretooluse.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';

const request = (invocationId = 'invocation-1'): RuntimeExecutionRequest => ({
  schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1,
  owner: { principalId: 'owner-1', hostInstanceId: 'host-1' }, identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId,
  strategy: { runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet' },
  prompt: { projectId: 'project-1', artifactId: 'prompt-1', kind: 'execution-input', purpose: 'prompt', version: 1, contentHash: 'a'.repeat(64), sizeBytes: 1, locator: 'inputs/prompt', mediaType: 'text/plain', origin: { kind: 'artifact' } },
  inputManifest: { projectId: 'project-1', artifactId: 'manifest-1', kind: 'execution-input', purpose: 'input-manifest', version: 1, contentHash: 'b'.repeat(64), sizeBytes: 1, locator: 'inputs/manifest', mediaType: 'text/plain', origin: { kind: 'artifact' } },
  cwd: { root: 'work-root', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' }, limits: { timeoutMs: 1000, maxEvents: 20, maxOutputBytes: 1000 }, recovery: { mode: 'new' },
  workAccess: { schemaVersion: 1, projectId: 'project-1', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', invocationId, executionVersion: 1, owner: { principalId: 'owner-1', hostInstanceId: 'host-1' }, strategy: { runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet' }, permissions: { grants: [], isolation: 'trusted_project' }, grantId: 'grant-1', policyDigest: 'a'.repeat(64), authentication: { status: 'ready', digest: 'b'.repeat(64), sourceRef: 'auth-1', kind: 'local_login' }, resources: { digest: 'c'.repeat(64), entries: [] } },
});
const wire = (command: string, id: string, toolName = 'Bash', cwd = '/work') => new TextEncoder().encode(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: { command }, tool_use_id: id, session_id: 'session-1', cwd, transcript_path: '/untrusted/transcript' }));
const make = (extra: Record<string, unknown> = {}) => {
  const r = request(); let configuration: unknown;
  const controller = createHarnessCommandController({ request: r, cwd: '/work', policy: { policyDigest: 'a'.repeat(64), rules: [{ executable: '/bin/echo', executableIdentity: 'sha256:echo', argv: ['ok'], approval: false }], protectedRoots: ['/core'] }, beforeTool: vi.fn(async () => ({ cwd: '/work' } as any)), inspectExecutable: vi.fn(async path => ({ path, identity: 'sha256:echo' })), inspectPaths: vi.fn(async () => []), timeoutMs: 100 });
  const supplied = { request: r, nativeSessionId: 'session-1', cwd: '/work', controller, capabilities: { versionVerified: true, sandbox: false, commandInterception: true, trustedHook: true, allowedCommands: true }, allowedCommands: [{ executable: '/bin/echo', argv: ['ok'] }], requiredTools: ['Bash'], timeoutMs: 100, assertCurrent: vi.fn(async () => ({ configuration, hookLoaded: true })), publish: vi.fn(), requestStop: vi.fn(), ...extra };
  const hook = createClaudePreToolUse(supplied as any); configuration = hook.configuration; return hook;
};
const decision = async (hook: ReturnType<typeof make>, bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(await hook.receive(bytes))).hookSpecificOutput.permissionDecision;

describe('P09-10 F-003 Claude PreToolUse', () => {
  it('allows an exact command without launching it', async () => expect(await decision(make(), wire('/bin/echo ok', 'call-1'))).toBe('allow'));
  it('fails closed for shell syntax, unknown tools, replay and forged context', async () => {
    const stop = vi.fn(); const hook = make({ requestStop: stop });
    expect(await decision(hook, wire('/bin/echo ok | cat', 'call-1'))).toBe('deny');
    expect(await decision(hook, wire('/bin/echo ok', 'call-2', 'Write'))).toBe('deny');
    expect(await decision(hook, wire('/bin/echo ok', 'call-1'))).toBe('deny');
    expect(await decision(hook, wire('/bin/echo ok', 'call-3', 'Bash', '/other'))).toBe('deny');
    expect(stop).toHaveBeenCalled();
  });
  it('redacts callback errors and keeps ownership on failure', async () => {
    const stop = vi.fn(); const hook = make({ requestStop: stop, assertCurrent: vi.fn(async () => { throw new Error('secret'); }) });
    const result = JSON.stringify(JSON.parse(new TextDecoder().decode(await hook.receive(wire('/bin/echo ok', 'call-1')))));
    expect(result).not.toContain('secret'); expect(result).toContain('deny'); expect(stop).toHaveBeenCalled();
  });
});
