import { describe, expect, it, vi } from 'vitest';
import type { HarnessAdapter, RuntimeExecutionRequest } from '../../../../packages/core/src/index.ts';
import { createStaticRuntimeCapabilityCatalog, createStaticRuntimeRegistry } from '../../../../packages/core/src/index.ts';
import { createHarnessCredentialDiagnostics, withHarnessCredentialGate } from '../../../../packages/host/src/runtime/harness-credentials.ts';

const projectId = '6a0cba96-71e1-44cd-814f-ca4b4f49db5e';
const secret = 'sk-SYNTHETIC-T006-DO-NOT-PROJECT';
const aliases = { pi_agent: 'pi', codex_cli: 'codex', claude_code: 'claude-cli' } as const;
const adapter = { start: async () => { throw new Error('not called'); } };
const catalog = createStaticRuntimeCapabilityCatalog(Object.values(aliases).map(runtimeId => ({
  runtimeId, providers: [{ providerId: 'provider', models: ['model'] }],
})));
const registry = createStaticRuntimeRegistry(Object.entries(aliases).map(([alias, runtimeId]) => ({
  descriptor: { schemaVersion: 1, runtimeId, contractVersion: 1, adapterVersion: 'test',
    providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: [],
    ...(alias === 'pi_agent' ? {} : { inputAliases: [alias] }) }, adapter,
})), catalog);
const selection = (runtime: string = 'pi_agent') => ({ projectId, runtime, provider: 'provider', credentialRef: 'credential://registered/source-1' });

describe('P09 F-006 trusted credential reference diagnostics', () => {
  it.each(Object.entries(aliases))('uses canonical registered identity for %s without probing models', async (inputRuntime, runtime) => {
    const inspect = vi.fn(async () => 'ready' as const);
    const resolve = vi.fn(async () => ({ projectId, runtime, provider: 'provider',
      credentialRef: selection().credentialRef, inspect }));
    const service = createHarnessCredentialDiagnostics({ registry, resolve, nowUtcMs: () => 100 });
    const result = await service.inspect(selection(inputRuntime));
    expect(result).toEqual({ schemaVersion: 1, state: 'ready', canStart: true, inference: 'not_checked' });
    expect(resolve).toHaveBeenCalledWith({ projectId, credentialRef: selection().credentialRef });
    expect(inspect).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain('credential://');
  });

  it.each(['pi_agent', 'codex_cli', 'claude_code'] as const)('reports missing, expired, revoked and denied sources for %s', async runtime => {
    const source = { projectId, runtime: aliases[runtime], provider: 'provider', credentialRef: selection().credentialRef };
    for (const [raw, state] of [['missing', 'authentication_missing'], ['expired', 'expired'], ['revoked', 'revoked'],
      ['invalid', 'authentication_rejected'], ['rejected', 'authentication_rejected'], ['not_checked', 'not_checked'], ['unknown', 'unknown']] as const) {
      const service = createHarnessCredentialDiagnostics({ registry, resolve: async () => ({ ...source, inspect: async () => raw }) });
      expect(await service.inspect(selection(runtime))).toMatchObject({ state, canStart: false, inference: 'not_checked' });
      await expect(service.assertReady(selection(runtime))).rejects.toThrow(`credential_${state}`);
    }
  });

  it('rejects missing reference, absent source and each binding mismatch without reading a secret', async () => {
    const inspect = vi.fn(async () => 'ready' as const);
    const source = { ...selection(), runtime: 'pi', inspect };
    const resolve = vi.fn(async () => source);
    const service = createHarnessCredentialDiagnostics({ registry, resolve });
    expect(await service.inspect({ ...selection(), credentialRef: undefined })).toMatchObject({ state: 'reference_missing', canStart: false });
    expect(resolve).not.toHaveBeenCalled();
    expect(await createHarnessCredentialDiagnostics({ registry, resolve: async () => undefined }).inspect(selection()))
      .toMatchObject({ state: 'source_missing', canStart: false });
    for (const patch of [{ projectId: 'other-project' }, { runtime: 'codex' }, { provider: 'other' }, { credentialRef: 'other-reference' }]) {
      const service = createHarnessCredentialDiagnostics({ registry, resolve: async () => ({ ...source, ...patch }) });
      expect(await service.inspect(selection())).toMatchObject({ state: 'binding_mismatch', canStart: false });
    }
    expect(inspect).not.toHaveBeenCalled();
  });

  it('never uses a cached ready result at startup and rejects revocation or expiration before source access', async () => {
    let revoked = false;
    let expiresAtUtcMs = 200;
    const inspect = vi.fn(async () => 'ready' as const);
    const service = createHarnessCredentialDiagnostics({ registry, nowUtcMs: () => 100, resolve: async () => ({
      ...selection(), runtime: 'pi', inspect, revoked, expiresAtUtcMs,
    }) });
    expect((await service.inspect(selection())).canStart).toBe(true);
    revoked = true;
    await expect(service.assertReady(selection())).rejects.toThrow('credential_revoked');
    revoked = false; expiresAtUtcMs = 100;
    await expect(service.assertReady(selection())).rejects.toThrow('credential_expired');
    expect(inspect).toHaveBeenCalledOnce();
  });

  it('projects only bounded states from thrown errors, malformed responses and synthetic secrets', async () => {
    for (const inspect of [async () => { throw new Error(secret); }, async () => ({ state: 'ready', apiKey: secret }) as never,
      async () => secret as never]) {
      const service = createHarnessCredentialDiagnostics({ registry, resolve: async () => ({ ...selection(), runtime: 'pi', inspect }) });
      const result = await service.inspect(selection());
      expect(result.canStart).toBe(false);
      expect(JSON.stringify(result)).not.toContain(secret);
      try { await service.assertReady(selection()); throw new Error('unexpected success'); }
      catch (error) { expect(String(error)).not.toContain(secret); expect(String(error)).toContain('credential_'); }
    }
  });

  it('rejects literal secrets, paths, credential URLs, unknown runtime and provider without source discovery', async () => {
    const resolve = vi.fn(async () => undefined);
    const service = createHarnessCredentialDiagnostics({ registry, resolve });
    for (const credentialRef of [secret, '/tmp/auth.json', 'https://user:password@example.test', 'Bearer secret']) {
      expect(await service.inspect({ ...selection(), credentialRef })).toMatchObject({ state: 'invalid_reference', canStart: false });
    }
    expect(await service.inspect({ ...selection(), runtime: 'unknown' })).toMatchObject({ state: 'unknown_runtime', canStart: false });
    expect(await service.inspect({ ...selection(), provider: 'other' })).toMatchObject({ state: 'binding_mismatch', canStart: false });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('bounds source inspection and aborts it without projecting source errors', async () => {
    let signal: AbortSignal | undefined;
    const service = createHarnessCredentialDiagnostics({ registry, timeoutMs: 10, resolve: async () => ({ ...selection(), runtime: 'pi',
      inspect: async context => { signal = context.signal; return await new Promise<never>(() => {}); },
    }) });
    expect(await service.inspect(selection())).toMatchObject({ state: 'not_checked', canStart: false });
    expect(signal?.aborted).toBe(true);
  });
});

it('rechecks credentials at adapter startup and prevents prepared execution after revocation', async () => {
  let revoked = false;
  const diagnostics = createHarnessCredentialDiagnostics({ registry, resolve: async () => ({
    ...selection(), runtime: 'pi', revoked, inspect: async () => 'ready',
  }) });
  const request = { projectId, strategy: { runtime: 'pi', provider: 'provider', model: 'model', credentialRef: selection().credentialRef } } as RuntimeExecutionRequest;
  const prepare = vi.fn(async (request: RuntimeExecutionRequest) => ({ request, capabilities: {
    initialInput: 'supported' as const, cancel: 'supported' as const, stop: 'supported' as const, usage: 'supported' as const,
    permissions: {}, isolation: {}, recovery: { conversation: 'unsupported' as const, checkpoint: 'unsupported' as const },
  } }));
  const start = vi.fn(async () => { throw new Error('not called'); });
  const adapter = withHarnessCredentialGate({ prepare, start } satisfies HarnessAdapter, diagnostics);
  const prepared = await adapter.prepare(request);
  expect(prepare).toHaveBeenCalledOnce();
  revoked = true;
  await expect(adapter.start(prepared)).rejects.toThrow('credential_revoked');
  expect(start).not.toHaveBeenCalled();
  await expect(adapter.prepare(request)).rejects.toThrow('credential_revoked');
  expect(prepare).toHaveBeenCalledOnce();
  await expect(adapter.start({ ...prepared })).rejects.toThrow('credential_preparation_unbound');
});
