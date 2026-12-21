import type { WorkRuntimeContext } from '../../../../packages/core/src/adapters/composition.ts';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createCodexWorkRuntimeFactory, createCodexAdapter } from '../../../../packages/host/src/runtime/index.js';
import type { CodexPreparationOptions } from '../../../../packages/host/src/runtime/codex-preparation.js';
import type { CommandProcessPort, RuntimeExecutionRequest } from '../../../../packages/core/src/index.js';
import { createStaticRuntimeCapabilityCatalog, createStaticRuntimeRegistry, validateRuntimeExecutionRequest } from '../../../../packages/core/src/index.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const ref = (purpose: string, body = '') => ({ projectId: 'project', artifactId: purpose, kind: 'execution-input', purpose,
  version: 1, contentHash: hash(body), sizeBytes: Buffer.byteLength(body), locator: purpose, mediaType: 'text/plain', origin: { kind: 'artifact' as const } });

function fixture(manifest = '{}') {
  const request = validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project', featureId: 'feature', sessionId: 'session', executionVersion: 1,
    owner: { principalId: 'owner', hostInstanceId: 'host' }, identity: { purpose: 'work', runId: 'run', taskId: 'task', attemptId: 'attempt' },
    invocationId: 'invocation', strategy: { runtime: 'codex', provider: 'provider', model: 'model' }, prompt: ref('prompt', 'hello'), inputManifest: ref('manifest', manifest),
    cwd: { root: 'managed-work', relativePath: 'attempt' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 1_000, maxEvents: 16, maxOutputBytes: 4_096 }, recovery: { mode: 'new' },
    workAccess: { schemaVersion: 1, projectId: 'project', runId: 'run', taskId: 'task', attemptId: 'attempt', invocationId: 'invocation', executionVersion: 1,
      owner: { principalId: 'owner', hostInstanceId: 'host' }, strategy: { runtime: 'codex', provider: 'provider', model: 'model' },
      permissions: { grants: [], isolation: 'trusted_project' }, grantId: 'grant', policyDigest: hash('policy'),
      authentication: { status: 'ready', digest: hash('auth'), sourceRef: 'auth', kind: 'local_login' }, resources: { digest: hash('resources'), entries: [] } } });
  const token = { binding: { id: 'binding', projectId: 'project', canonicalPath: '/repo', gitCommonDir: '/repo/.git', repoIdentity: 'repo', revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1 },
    authorizedRoot: '/work', canonicalPath: '/work/attempt', resourceKey: 'workspace:key' };
  const options: CodexPreparationOptions = {
    executable: '/opt/codex', executableIdentity: 'file:verified',
    probe: { available: true, version: '0.155.1', jsonl: 'supported', authentication: 'supported', capabilities: {
      initialInput: 'supported', cancel: 'unverified', stop: 'unverified', usage: 'unverified', permissions: {}, isolation: { trusted_project: 'supported' },
      recovery: { conversation: 'unsupported', checkpoint: 'unsupported' },
    } },
    workspace: { request, identity: { projectId: 'project', attemptId: 'attempt', owner: 'owner', hostInstanceId: 'host', executionVersion: 1 }, workspace: token,
      authority: { inspect: value => value === token ? token : (() => { throw Error('forged'); })(), verify: async () => token }, workspaceRoots: { 'managed-work': '/work' },
      expectedBranch: 'approved', inspect: async () => ({ canonicalPath: '/work/attempt', gitCommonDir: '/repo/.git', repoIdentity: 'repo', branch: 'approved', directoryIdentity: { device: '1', inode: '2', birthtimeNs: '3' } }),
      currentRequest: async () => request },
    environmentPolicy: { bindings: [], authorize: async () => ({ state: 'ready', environmentRefs: [], authentication: { kind: 'local_login', sourceRef: 'auth', pluginId: null, environmentRefs: [] } }), resolve: async () => '/tmp' },
    resolve: async () => ({ request, cwd: '/work/attempt', prompt: 'hello', inputManifest: manifest, environment: {} }),
    native: { capabilities: { versionVerified: true, sandbox: true, commandInterception: true, trustedHook: true, allowedCommands: false }, allowedCommands: [], controller: { authorize: async () => { throw Error('unused'); }, execute: async () => { throw Error('unused'); }, executeProcess: async () => { throw Error('unused'); } } },
    verifyNative: async binding => ({ binding, hookLoaded: true, configurationIsolated: true, authenticationBound: true }),
  };
  return { request, options };
}

function context(catalog = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'codex', contractVersion: 2, providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] }])): WorkRuntimeContext {
  return { capabilityCatalog: catalog, workspaceRoots: {}, reader: () => undefined, commitCommandIdentity: async identity => ({ launchId: identity.launchId }) };
}

function processPort(): { port: CommandProcessPort; starts: ReturnType<typeof vi.fn>; stdin: string[] } {
  const starts = vi.fn(); const stdin: string[] = [];
  const port: CommandProcessPort = { start: async (command, confirm) => { starts(); await confirm({ launchId: 'launch', pid: 1, processGroupId: 1, startTime: 'start' }); stdin.push(Buffer.from(command.stdin!).toString());
    return { identity: { launchId: 'launch', pid: 1, processGroupId: 1, startTime: 'start' }, output: (async function* () { yield { stream: 'stdout' as const, bytes: Buffer.from('{"type":"thread.started","thread_id":"native"}\n{"type":"item.completed","item":{"type":"agent_message","id":"message","text":"reply"}}\n{"type":"turn.completed"}\n') }; })(),
      result: Promise.resolve({ exitCode: 0, signal: null, reason: null, outputBytes: 1, droppedOutputBytes: 0, stop: { confirmed: true } }), stopped: Promise.resolve({ confirmed: true }), cancel: async () => ({ accepted: true }), query: () => ({ identity: { launchId: 'launch', pid: 1, processGroupId: 1, startTime: 'start' }, state: 'running', bufferedOutputBytes: 0 }) };
  } };
  return { port, starts, stdin };
}

describe('P09-F008 Codex independent static assembly and offline contract smoke', () => {
  it.each([true, false])('delivers only verified mandatory inputs before the Codex command, valid=%s', async valid => {
    const manifest = JSON.stringify({ projectId: 'project', featureId: 'feature', taskId: 'task' });
    const f = fixture(manifest);
    const transport = processPort();
    const doc = (content: string, required: boolean) => ({ path: content + '.md', role: required ? 'prd' : 'design',
      required, content, sizeBytes: content.length, sha256: hash(content) });
    const snapshot = JSON.stringify({ schemaVersion: 1, source: 'managed-project-documents', featureId: 'feature',
      featureMapped: true, missing: [], omissions: [], repositoryHead: null, mapping: null,
      documents: [doc('FROZEN', true), doc('EXCLUDED', false)] });
    const reference = { ...ref('requirements', snapshot), locator: 'managed-documents/contexts/feature/hash' };
    const adapter = createCodexAdapter({ preparation: () => f.options, process: transport.port,
      confirm: async identity => ({ launchId: identity.launchId }), inspectExecutable: async path => ({ path, identity: 'file:verified' }),
      maxExecutions: 2, documentReader: () => ({ list: () => [reference, f.request.inputManifest],
        read: async purpose => purpose === 'requirements' ? { ...reference, content: Buffer.from(valid ? snapshot : 'tampered') }
          : { ...f.request.inputManifest, content: Buffer.from(manifest) } }) });
    if (!valid) {
      await expect(adapter.prepare(f.request)).rejects.toMatchObject({ reason: 'native_document_integrity' });
      expect(transport.starts).not.toHaveBeenCalled();
      return;
    }
    const handle = await adapter.start(await adapter.prepare(f.request));
    await handle.send();
    const events = [];
    for await (const event of handle.events) events.push(event);
    expect(transport.stdin[0]).toContain('FROZEN');
    expect(transport.stdin[0]).not.toContain('EXCLUDED');
    expect(JSON.stringify(events)).toContain('native.document.delivered');
    expect(JSON.stringify(events)).not.toContain('FROZEN');
    expect(await handle.result).toMatchObject({ terminal: 'completed', lastEventSequence: events.length });
  });
  it('exports a Host factory that registers Codex without loading Pi or starting a process', async () => {
    const f = fixture(); const transport = processPort(); const factory = createCodexWorkRuntimeFactory({
      descriptor: { schemaVersion: 1, runtimeId: 'codex', contractVersion: 2, adapterVersion: '1.0.0', sdkVersion: '0.155.1', providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] },
      capabilities: f.options.probe.capabilities, forRequest: async () => ({ ...f.options, process: transport.port, confirm: async (identity: import('../../../../packages/core/src/ports/command-process.ts').CommandProcessIdentity) => ({ launchId: identity.launchId }), inspectExecutable: async (path: string) => ({ path, identity: 'file:verified' }), maxExecutions: 4 }),
    });
    const assembly = factory(context());
    expect(assembly.entries).toHaveLength(1); expect(assembly.entries[0]?.descriptor.runtimeId).toBe('codex'); expect(transport.starts).not.toHaveBeenCalled();
    const prepared = await (assembly.entries[0]!.adapter as { prepare: (r: RuntimeExecutionRequest) => Promise<any> }).prepare(f.request);
    const handle = await (assembly.entries[0]!.adapter as { start: (p: any) => Promise<any> }).start(prepared);
    await handle.send(); const events = []; for await (const event of handle.events) events.push(event);
    expect(await handle.result).toMatchObject({ terminal: 'completed', providerSessionId: 'native' }); expect(events.map((event: any) => event.kind)).toEqual(['diagnostic', 'message', 'usage']);
    expect(await handle.usage()).toMatchObject({ inputTokens: null, outputTokens: null, completeness: 'unknown' }); expect(transport.stdin).toEqual(['hello']); expect(transport.starts).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'duplicate', 'version', 'capability'] as const)('rejects %s runtime assembly without Pi fallback', async mode => {
    const f = fixture(); const transport = processPort(); const options = { descriptor: { schemaVersion: 1 as const, runtimeId: 'codex', contractVersion: 2 as const, adapterVersion: '1.0.0', providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] }, capabilities: f.options.probe.capabilities, forRequest: async () => ({ ...f.options, process: transport.port, confirm: async (identity: import('../../../../packages/core/src/ports/command-process.ts').CommandProcessIdentity) => ({ launchId: identity.launchId }), inspectExecutable: async (path: string) => ({ path, identity: 'file:verified' }), maxExecutions: 4 }) };
    const factory = createCodexWorkRuntimeFactory(options);
    if (mode === 'missing') expect(() => factory(context(createStaticRuntimeCapabilityCatalog([])))).toThrow();
    if (mode === 'duplicate') { const entry = factory(context()).entries[0]!; expect(() => createStaticRuntimeRegistry([entry, entry], context().capabilityCatalog)).toThrow(); }
    if (mode === 'version') expect(() => factory(context(createStaticRuntimeCapabilityCatalog([{ runtimeId: 'codex', contractVersion: 1, providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] }])))).toThrow();
    if (mode === 'capability') await expect((async () => factory(context(createStaticRuntimeCapabilityCatalog([{ runtimeId: 'codex', contractVersion: 2, providers: [{ providerId: 'other', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] }]))))()).rejects.toThrow();
  });

  it('keeps direct adapter usable when the optional Codex capability is absent and rejects unsupported input', async () => {
    const f = fixture(); const transport = processPort(); const adapter = createCodexAdapter({ preparation: () => f.options, process: transport.port, confirm: async (identity: import('../../../../packages/core/src/ports/command-process.ts').CommandProcessIdentity) => ({ launchId: identity.launchId }), inspectExecutable: async (path: string) => ({ path, identity: 'file:verified' }), maxExecutions: 2 });
    await expect(adapter.prepare({} as RuntimeExecutionRequest)).rejects.toMatchObject({ kind: 'validation' });
    expect(transport.starts).not.toHaveBeenCalled();
  });
});
