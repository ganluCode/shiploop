import { describe, expect, it, vi } from 'vitest';
import type { HarnessPrivateContext } from '../../../../packages/core/src/application/harness-preparation.ts';
import type { HarnessProcessLauncher } from '../../../../packages/core/src/adapters/process/harness-process.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { CommandProcessResult } from '../../../../packages/core/src/ports/command-process.ts';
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
const init = (sessionId = 'native-1') => Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\n');
const terminal = (sessionId = 'native-1') => Buffer.from(JSON.stringify({ type: 'result', subtype: 'success', session_id: sessionId, result: 'ok' }) + '\n');
function launcher(start: HarnessProcessLauncher['start']): HarnessProcessLauncher { return { start }; }
function processHandle(overrides: { readonly stopped?: Promise<{ readonly confirmed: boolean }>; readonly result?: Promise<{ readonly exitCode: number | null; readonly signal: string | null; readonly reason: null }>; readonly cancel?: () => Promise<{ readonly accepted: boolean }>; readonly stop?: () => Promise<{ readonly confirmed: boolean }> } = {}) {
  return {
    identity: { launchId: 'launch-1', pid: 42, processGroupId: 42, startTime: 'start-1' }, close: () => {},
    result: (overrides.result ?? Promise.resolve({ exitCode: 0, signal: null, reason: null as null })).then(result => ({ ...result, outputBytes: 0, droppedOutputBytes: 0, stop: { confirmed: true } })),
    outputDone: Promise.resolve({ reason: null }), stopped: overrides.stopped ?? Promise.resolve({ confirmed: true }),
    cancel: overrides.cancel ?? vi.fn(async () => ({ accepted: true })), stop: overrides.stop ?? vi.fn(async () => ({ confirmed: true })),
  };
}

describe('P09-10 F-007 Claude cancellation, deadlines and independent stop evidence', () => {
  it('accepts pre-send cancellation without launching Claude and resolves separate unknown stop evidence', async () => {
    const start = vi.fn(async () => processHandle());
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    await expect(handle.cancel()).resolves.toEqual({ accepted: true, reason: null });
    await expect(handle.send()).rejects.toMatchObject({ reason: 'claude_cancelled' });
    await expect(handle.result).resolves.toMatchObject({ terminal: 'cancelled', reason: 'claude_cancelled' });
    await expect(handle.stopped).resolves.toMatchObject({ confirmed: false, detail: 'claude_not_started' });
    expect(start).not.toHaveBeenCalled();
  });

  it('shares one running cancellation path and keeps a completed result against a late cancel', async () => {
    const cancel = vi.fn(async () => ({ accepted: true }));
    const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => {
      await input.onOutput({ stream: 'stdout', bytes: Buffer.concat([init(), terminal()]) });
      return processHandle({ cancel });
    });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    await handle.send();
    await expect(handle.result).resolves.toMatchObject({ terminal: 'completed' });
    await expect(handle.cancel()).resolves.toEqual({ accepted: false, reason: 'claude_execution_terminal' });
    await expect(handle.cancel()).resolves.toEqual({ accepted: false, reason: 'claude_execution_terminal' });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('keeps a refused stop unconfirmed and does not turn process completion into proof', async () => {
    const stop = vi.fn(async () => ({ confirmed: false }));
    const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => {
      await input.onOutput({ stream: 'stdout', bytes: init() });
      return processHandle({ stop, stopped: Promise.resolve({ confirmed: false }) });
    });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    await handle.send();
    await expect(handle.stop()).resolves.toMatchObject({ confirmed: false, detail: 'claude_process_stop_unconfirmed' });
    await expect(handle.stopped).resolves.toMatchObject({ confirmed: false });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('stops after a protocol failure and keeps the observed event watermark', async () => {
    const stop = vi.fn(async () => ({ confirmed: false }));
    let releaseOutput!: () => void;
    let finishOutput!: () => void;
    const outputReady = new Promise<void>(resolve => { releaseOutput = resolve; });
    const outputDone = new Promise<{ readonly reason: null }>(resolve => { finishOutput = () => resolve({ reason: null }); });
    const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => {
      const process = processHandle({ stop, stopped: Promise.resolve({ confirmed: false }) });
      void outputReady.then(async () => { try { await input.onOutput({ stream: 'stdout', bytes: Buffer.concat([init(), Buffer.from('{bad-json}' + String.fromCharCode(10))]) }); } finally { finishOutput(); } }).catch(() => undefined);
      return { ...process, outputDone };
    });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000, launch: launcher(start), eventIdentityPrefix: 'claude.invocation-1' });
    await handle.send(); releaseOutput();
    await expect(handle.result).resolves.toMatchObject({ terminal: 'failed', lastEventSequence: 1 });
    await expect(handle.stopped).resolves.toMatchObject({ confirmed: false });
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe('Claude observed usage survives missing native terminal', () => {
  it.each([false, true])('deduplicates message usage and uses final totals when present=%s', async final => {
    const record = (value: object) => Buffer.from(JSON.stringify(value) + '\n');
    const assistant = (id: string, input: number, output: number) => record({ type: 'assistant', session_id: 'native-1',
      message: { id, content: [{ type: 'text', text: 'partial' }], usage: { input_tokens: input, output_tokens: output } } });
    const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => {
      await input.onOutput({ stream: 'stdout', bytes: Buffer.concat([init(), assistant('one', 5, 2), assistant('one', 5, 2), assistant('two', 7, 3),
        ...(final ? [record({ type: 'result', subtype: 'success', session_id: 'native-1', result: 'ok', usage: { input_tokens: 13, output_tokens: 7 } })] : [])]) });
      return processHandle({ result: Promise.resolve({ exitCode: final ? 0 : 7, signal: null, reason: null }) });
    });
    const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000,
      launch: launcher(start), eventIdentityPrefix: 'claude.observed-usage' });
    await handle.send();
    await expect(handle.result).resolves.toMatchObject({ terminal: final ? 'completed' : 'failed',
      usage: { basis: 'reported', inputTokens: final ? 13 : 12, outputTokens: final ? 7 : 5, costUsdMicros: null } });
    await expect(handle.usage()).resolves.toMatchObject({ inputTokens: final ? 13 : 12, outputTokens: final ? 7 : 5 });
  });
});

it('finalizes stream framing and preserves a truncated-record failure with observed usage', async () => {
  const stop = vi.fn(async () => ({ confirmed: true }));
  const start = vi.fn(async (input: Parameters<HarnessProcessLauncher['start']>[0]) => {
    const observed = Buffer.from(JSON.stringify({ type: 'assistant', session_id: 'native-1',
      message: { id: 'partial', content: [{ type: 'text', text: 'partial' }], usage: { input_tokens: 5, output_tokens: 2 } } }) + '\n');
    await input.onOutput({ stream: 'stdout', bytes: Buffer.concat([init(), observed, Buffer.from('{"type":"result","subtype":')]) });
    return processHandle({ stop });
  });
  const handle = await createClaudeHarnessConnection({ request: request(), context, deadline: Date.now() + 10_000,
    launch: launcher(start), eventIdentityPrefix: 'claude.truncated' });
  await handle.send();
  await expect(handle.result).resolves.toMatchObject({ terminal: 'failed', reason: 'claude_truncated_record', usage: { inputTokens: 5, outputTokens: 2 } });
  expect(stop).toHaveBeenCalledOnce();
});
