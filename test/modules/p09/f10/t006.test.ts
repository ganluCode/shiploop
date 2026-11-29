import { describe, expect, it, vi } from 'vitest';
import type { HarnessPrivateContext } from '../../../../packages/core/src/application/harness-preparation.ts';
import type { HarnessProcessLauncher } from '../../../../packages/core/src/adapters/process/harness-process.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { CommandProcessError } from '../../../../packages/core/src/ports/command-process.ts';
import { createClaudeHarnessConnection } from '../../../../packages/host/src/runtime/claude-harness-adapter.ts';

const request = (): RuntimeExecutionRequest => ({
  schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 2,
  owner: { principalId: 'owner-1', hostInstanceId: 'host-1' }, identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1',
  strategy: { runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet' },
  prompt: { projectId: 'project-1', artifactId: 'prompt-1', kind: 'execution-input', purpose: 'prompt', version: 1, contentHash: 'a'.repeat(64), sizeBytes: 1, locator: 'inputs/prompt', mediaType: 'text/plain', origin: { kind: 'artifact' } },
  inputManifest: { projectId: 'project-1', artifactId: 'manifest-1', kind: 'execution-input', purpose: 'input-manifest', version: 1, contentHash: 'b'.repeat(64), sizeBytes: 1, locator: 'inputs/manifest', mediaType: 'text/plain', origin: { kind: 'artifact' } },
  cwd: { root: 'work-root', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' }, limits: { timeoutMs: 10_000, maxEvents: 100, maxOutputBytes: 100_000 }, recovery: { mode: 'new' },
});
const context: HarnessPrivateContext = { prompt: 'p', inputManifest: 'm', cwd: '/work', environment: {}, toolEnvironment: {} };
const native = () => Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'native-1' }) + '\n' + JSON.stringify({ type: 'result', subtype: 'success', session_id: 'native-1', result: 'ok' }) + '\n');
function launcher(start: HarnessProcessLauncher['start']): HarnessProcessLauncher { return { start }; }

const processHandle = (output = native()) => ({
  identity: { launchId: 'launch-1', pid: 42, processGroupId: 42, startTime: 'os-start' },
  result: Promise.resolve({ exitCode: 0, signal: null, reason: null, outputBytes: output.byteLength, droppedOutputBytes: 0, stop: { confirmed: true } }),
  stopped: Promise.resolve({ confirmed: true }),
  output: { async *[Symbol.asyncIterator]() { yield { stream: 'stdout' as const, bytes: output }; } },
  cancel: vi.fn(async () => ({ accepted: true })), stop: vi.fn(async () => ({ confirmed: true })), close: vi.fn(), outputDone: Promise.resolve({ reason: null }),
});

describe('P09-10 F-006 Claude prepare/start/send', () => {
  it('does not launch in start and overlapping sends deliver one prompt', async () => {
    const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => { const handle = processHandle(); expect(input.stdin).toEqual(Buffer.from('p')); await input.onOutput({ stream: 'stdout', bytes: native() }); return handle; });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    expect(start).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([handle.send(), handle.send()]);
    expect(first).toEqual({ accepted: true, reason: null }); expect(second).toEqual(first); expect(start).toHaveBeenCalledTimes(1);
    await expect(handle.result).resolves.toMatchObject({ terminal: 'completed', providerSessionId: 'native-1' });
  });

  it('retains identity confirmation rejection without a second process', async () => {
    const start = vi.fn(async () => { throw new CommandProcessError('confirmation_failed'); });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    await expect(handle.send()).rejects.toMatchObject({ kind: 'process', reason: 'claude_process_start_failed' });
    await expect(handle.send()).rejects.toMatchObject({ kind: 'process', reason: 'claude_process_start_failed' });
    expect(start).toHaveBeenCalledTimes(1);
  });
  it('keeps a rejected first launch and never retries it', async () => {
    const start = vi.fn(async () => { throw new Error('secret'); });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    await expect(handle.send()).rejects.toMatchObject({ kind: 'process', reason: 'claude_process_start_failed' });
    await expect(handle.send()).rejects.toMatchObject({ kind: 'process', reason: 'claude_process_start_failed' });
    await expect(handle.result).rejects.toMatchObject({ kind: 'process', reason: 'claude_process_start_failed' });
    expect(start).toHaveBeenCalledTimes(1);
  });
});
