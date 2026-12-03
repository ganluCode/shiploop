import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import * as hostRuntime from '../../../../packages/host/src/runtime/index.ts';
import {
  createStaticRuntimeCapabilityCatalog,
  createStaticRuntimeRegistry,
  validateRuntimeExecutionRequest,
} from '../../../../packages/core/src/index.ts';
import type { HarnessProcessLauncher } from '../../../../packages/core/src/adapters/process/harness-process.ts';
import type { HarnessPrivateContext } from '../../../../packages/core/src/application/harness-preparation.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { createClaudeHarnessConnection } from '../../../../packages/host/src/runtime/claude-harness-adapter.ts';
import { CLAUDE_CLI_PROFILE } from '../../../../packages/host/src/runtime/claude-cli-contract.ts';

const digest = 'a'.repeat(64);

function request(overrides: Partial<RuntimeExecutionRequest> = {}): RuntimeExecutionRequest {
  const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: purpose, kind: 'execution-input' as const,
    purpose, version: 1, contentHash: digest, sizeBytes: 1, locator: `inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' as const } });
  return validateRuntimeExecutionRequest({
    schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1,
    owner: { principalId: 'owner-1', hostInstanceId: 'host-1' },
    identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1',
    strategy: { runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet' },
    prompt: ref('prompt'), inputManifest: ref('input-manifest'), cwd: { root: 'work-root', relativePath: '.' },
    permissions: { grants: [], isolation: 'trusted_project' }, limits: { timeoutMs: 10_000, maxEvents: 100, maxOutputBytes: 100_000 },
    recovery: { mode: 'new' }, ...overrides,
  });
}

const context: HarnessPrivateContext = {
  prompt: 'approved prompt with spaces', inputManifest: '{"projectRules":"approved"}', cwd: '/tmp/approved-worktree',
  environment: { LANG: 'C.UTF-8' }, toolEnvironment: {},
};

const stream = (sessionId = 'native-1') => [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }),
  JSON.stringify({ type: 'assistant', session_id: sessionId, message: { id: 'message-1', role: 'assistant', content: [
    { type: 'text', text: 'completed' }, { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo ok' } },
  ] } }),
  JSON.stringify({ type: 'user', session_id: sessionId, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok', is_error: false }] } }),
  JSON.stringify({ type: 'permission', session_id: sessionId, decision: 'allow' }),
  JSON.stringify({ type: 'result', subtype: 'success', session_id: sessionId, result: 'completed' }),
].join('\n') + '\n';

function launcher(start: HarnessProcessLauncher['start']): HarnessProcessLauncher { return { start }; }

function processHandle() {
  return {
    identity: { launchId: 'launch-1', pid: 42, processGroupId: 42, startTime: 'start-1' },
    close: () => {},
    result: Promise.resolve({ exitCode: 0, signal: null, reason: null, outputBytes: 0, droppedOutputBytes: 0, stop: { confirmed: true } }),
    outputDone: Promise.resolve({ reason: null }), stopped: Promise.resolve({ confirmed: true }),
    cancel: vi.fn(async () => ({ accepted: true })), stop: vi.fn(async () => ({ confirmed: true })),
  };
}

describe('P09-10 F-009 Claude trusted assembly offline smoke', () => {
  it('exports the opt-in Claude factory and keeps Core free of vendor route imports', () => {
    expect(hostRuntime.createClaudeHarnessWorkRuntimeFactory).toBeTypeOf('function');
    expect(hostRuntime.createClaudeHarnessConnection).toBeTypeOf('function');
    expect(CLAUDE_CLI_PROFILE.profileId).toBe('claude-code-stream-json-2.1.333');
    const core = readFileSync(new URL('../../../../packages/core/src/index.ts', import.meta.url), 'utf8');
    expect(core).not.toMatch(/claude|pi-adapter|@earendil-works/);
    const piAssembly = readFileSync(new URL('../../../../packages/host/src/runtime/production-pi.ts', import.meta.url), 'utf8');
    expect(piAssembly).toMatch(/createPiWorkRuntimeFactory/);
  });

  it('static registration rejects missing, duplicate and incompatible Claude entries without Pi fallback', () => {
    const descriptor = { schemaVersion: 1 as const, runtimeId: 'claude-cli', contractVersion: 2 as const,
      adapterVersion: '0.1.0', providers: [{ providerId: 'anthropic', models: ['claude-sonnet'] }],
      permissionGrants: [], isolationModes: ['trusted_project'] };
    const configuration = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'claude-cli', providers: descriptor.providers, contractVersion: 2,
      permissionGrants: [], isolationModes: ['trusted_project'] }]);
    const adapter = { prepare: vi.fn(), start: vi.fn() };
    const capabilities = { initialInput: 'supported' as const, cancel: 'supported' as const, stop: 'supported' as const,
      usage: 'unverified' as const, permissions: {}, isolation: { trusted_project: 'supported' as const },
      recovery: { conversation: 'unverified' as const, checkpoint: 'unsupported' as const } };
    const entry = { descriptor, adapter, capabilities };
    expect(() => createStaticRuntimeRegistry([entry], configuration)).not.toThrow();
    expect(() => createStaticRuntimeRegistry([entry, entry], configuration))
      .toThrow('duplicate_runtime_id');
    expect(() => createStaticRuntimeRegistry([{ descriptor: { ...descriptor, runtimeId: 'pi' }, adapter, capabilities }], configuration))
      .toThrow('unknown_runtime');
    expect(() => createStaticRuntimeRegistry([{ descriptor: { ...descriptor, contractVersion: 1 as const }, adapter }], configuration))
      .toThrow('contract_version_mismatch');
  });

  it('exercises the connector with a prepared context, tool/session events, result and missing usage', async () => {
    const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => {
      expect(input.context.prompt).toBe(context.prompt);
      expect(input.context.inputManifest).toBe(context.inputManifest);
      expect(input.context.cwd).toBe(context.cwd);
      expect(input.stdin).toEqual(Buffer.from(context.prompt));
      await input.onOutput({ stream: 'stdout', bytes: Buffer.from(stream()).subarray(0, 37) });
      await input.onOutput({ stream: 'stdout', bytes: Buffer.from(stream()).subarray(37) });
      return processHandle();
    });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000,
      launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    const [first, replay] = await Promise.all([handle.send(), handle.send()]);
    expect(first).toEqual({ accepted: true, reason: null });
    expect(replay).toEqual(first);
    expect(start).toHaveBeenCalledTimes(1);
    const events = [];
    for await (const event of handle.events) events.push(event);
    expect(events.map(event => event.kind)).toEqual(['diagnostic', 'message', 'tool_started', 'tool_finished', 'diagnostic', 'diagnostic']);
    await expect(handle.result).resolves.toMatchObject({ terminal: 'completed', providerSessionId: 'native-1', usage: null });
    await expect(handle.usage()).resolves.toBeNull();
    await expect(handle.stopped).resolves.toMatchObject({ confirmed: true });
  });

  it('supports pre-send cancellation and explicitly rejects unsupported recovery without starting a process', async () => {
    const start = vi.fn(async () => processHandle());
    const cancelled = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000,
      launch: launcher(start), eventIdentityPrefix: 'claude.cancelled' });
    await expect(cancelled.cancel()).resolves.toEqual({ accepted: true, reason: null });
    await expect(cancelled.send()).rejects.toMatchObject({ reason: 'claude_cancelled' });
    await expect(cancelled.result).resolves.toMatchObject({ terminal: 'cancelled', usage: null });
    expect(start).not.toHaveBeenCalled();

    const source = { schemaVersion: 1 as const, purpose: 'work' as const, kind: 'conversation' as const,
      sourceProjectId: 'project-1', sourceSessionId: 'old-session', sourceTaskId: 'task-1', sourceAttemptId: 'old-attempt',
      runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet', providerSessionId: 'native-old',
      nativeArchiveRef: 'archive-1', nativeFormat: 'claude-stream-json', nativeFormatVersion: '1', sourceDigest: digest };
    await expect(createClaudeHarnessConnection({ request: request({ recovery: { mode: 'required', kind: 'conversation', source } }),
      context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.recovery' }))
      .rejects.toMatchObject({ kind: 'configuration', reason: 'claude_recovery_unavailable' });
  });

  it('does not treat a nonzero process exit and missing terminal as success', async () => {
    const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => {
      await input.onOutput({ stream: 'stdout', bytes: Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'native-1' }) + '\n') });
      return { ...processHandle(), result: Promise.resolve({ exitCode: 7, signal: null, reason: null, outputBytes: 0, droppedOutputBytes: 0, stop: { confirmed: true } }) };
    });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000,
      launch: launcher(start), eventIdentityPrefix: 'claude.failure' });
    await handle.send();
    await expect(handle.result).resolves.toMatchObject({ terminal: 'failed', reason: 'claude_process_unknown_exit' });
  });
});
