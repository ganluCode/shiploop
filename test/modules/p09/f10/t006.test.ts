import { describe, expect, it, vi } from 'vitest';
import type { HarnessPrivateContext } from '../../../../packages/core/src/application/harness-preparation.ts';
import type { HarnessProcessLauncher } from '../../../../packages/core/src/adapters/process/harness-process.ts';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import { CommandProcessError } from '../../../../packages/core/src/ports/command-process.ts';
import { createClaudeHarnessConnection } from '../../../../packages/host/src/runtime/claude-harness-adapter.ts';
import { claudeDocuments, prepareNativeDocuments } from '../../../../packages/host/src/runtime/native-documents.ts';
import { createHash } from 'node:crypto';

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
  it.each(['codex','claude-cli'])('scopes %s document search to the same planning grant and revokes it', async runtime => {
    const req = request();
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const manifest = JSON.stringify({ projectId: req.projectId, featureId: req.featureId, planningTaskId: 'task-1', runId: 'run-1' });
    const snapshot = JSON.stringify({ schemaVersion: 1, source: 'managed-project-documents', featureId: req.featureId,
      featureMapped: true, missing: [], omissions: [], repositoryHead: null, mapping: null,
      documents: [{ path: 'prd.md', role: 'prd', required: true, content: 'FROZEN', sizeBytes: 6, sha256: hash('FROZEN') }] });
    const inputManifest = { ...req.inputManifest, contentHash: hash(manifest), sizeBytes: manifest.length };
    const ref = { ...inputManifest, purpose: 'requirements', artifactId: 'docs', contentHash: hash(snapshot),
      sizeBytes: snapshot.length, locator: 'managed-documents/contexts/feature-1/hash' };
    const revoke = vi.fn();
    const read = vi.fn(async (value: unknown) => (value as {path?:string}).path
      ? { path: 'api.md', content: 'schema', sha256: hash('schema') } : { results: [{ path: 'api.md' }], nextCursor: null });
    const docs = await prepareNativeDocuments({ ...req, strategy: { ...req.strategy, runtime }, inputManifest,
      prompt: { ...req.prompt, kind: 'planning-prompt' } }, { list: () => [ref, inputManifest],
      read: async purpose => purpose === ref.purpose ? { ...ref, content: Buffer.from(snapshot) }
        : { ...inputManifest, content: Buffer.from(manifest) } },
      () => ({ revoke, documents: read, invoke: async () => { throw new Error('unused'); } }));
    await docs!.tools!.search_project_documents({ query: 'api' });
    await docs!.tools!.read_project_document({ path: 'api.md' });
    const evidence = await docs!.evidence(context.cwd, '');
    expect(evidence.map(item => item.code)).toEqual(['native.document.delivered', 'native.document.read']);
    expect(revoke).toHaveBeenCalledTimes(1);
    await expect(docs!.tools!.read_project_document({ path: 'api.md' })).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('delivers frozen documents to Claude and reports missing review without leaking text', async () => {
    const req = request();
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const manifest = JSON.stringify({ projectId: req.projectId, featureId: req.featureId, taskId: 'task-1',
      task: { acceptance: { criteria: ['[design:prd.md] enforce schema'] } } });
    const snapshot = JSON.stringify({ schemaVersion: 1, source: 'managed-project-documents', featureId: req.featureId,
      featureMapped: true, missing: [], omissions: [], repositoryHead: null, mapping: null,
      documents: [{ path: 'prd.md', role: 'prd', required: true, content: 'FROZEN', sizeBytes: 6, sha256: hash('FROZEN') }] });
    const inputManifest = { ...req.inputManifest, contentHash: hash(manifest), sizeBytes: manifest.length };
    const ref = { ...inputManifest, purpose: 'requirements', artifactId: 'docs', contentHash: hash(snapshot),
      sizeBytes: snapshot.length, locator: 'managed-documents/contexts/feature-1/hash' };
    const ctx = { ...context, inputManifest: manifest };
    const docs = await prepareNativeDocuments({ ...req, inputManifest }, { list: () => [ref, inputManifest],
      read: async purpose => purpose === ref.purpose ? { ...ref, content: Buffer.from(snapshot) }
        : { ...inputManifest, content: Buffer.from(manifest) } });
    claudeDocuments.set(ctx, docs!);
    const handle = await createClaudeHarnessConnection({ request: { ...req, inputManifest }, context: ctx,
      deadline: Date.now() + 10000, eventIdentityPrefix: 'claude.invocation-1', launch: launcher(async input => {
        expect(Buffer.from(input.stdin!).toString()).toContain('FROZEN');
        await input.onOutput({ stream: 'stdout', bytes: native() });
        return processHandle();
      }) });
    await handle.send();
    const events = [];
    for await (const event of handle.events) events.push(event);
    expect(JSON.stringify(events)).toContain('native.document.delivered');
    expect(JSON.stringify(events)).toContain(':missing');
    expect(JSON.stringify(events)).not.toContain('FROZEN');
    expect((await handle.result).lastEventSequence).toBe(events.length);
  });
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
