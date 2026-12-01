import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createCommandProcessAdapter } from '../../../../packages/core/src/adapters/composition.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createStaticRuntimeCapabilityCatalog, createStaticRuntimeRegistry, computeExecutionConfigurationDigest, createLegacyHarnessBridge } from '../../../../packages/core/src/index.ts';
import type { HarnessAdapter, HarnessCapabilities, RuntimeExecutionRequest, ExecutionConfigurationSnapshot } from '../../../../packages/core/src/index.ts';
import type { WorkRuntimeFactory } from 'shiploop-core/assembly';
import { piRequest } from '../../../helpers/p04-1/pi-adapter-fixture.ts';
import { productionHarnessOptions } from '../../../../packages/host/src/runtime/production-harness-options.ts';
import { createProductionHarnessFactory, productionHarnessLaunchSettings } from '../../../../packages/host/src/runtime/production-harness.ts';

const capabilities: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported',
  permissions: { 'fs.read': 'supported' }, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
function fixture() {
  let valid = true;
  let snapshot: ExecutionConfigurationSnapshot | undefined;
  const starts = vi.fn(), inputs: RuntimeExecutionRequest[] = [];
  const routes = (['pi', 'codex', 'claude-cli'] as const).map(runtimeId => {
    const descriptor = { schemaVersion: 1 as const, runtimeId, adapterVersion: 'offline', contractVersion: 2 as const,
      providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: ['fs.read'], isolationModes: ['trusted_project'] };
    const adapter: HarnessAdapter = { async prepare(request) { inputs.push(request); return { request, capabilities }; }, start: starts };
    return { runtimeId, factory: (() => ({ entries: [{ descriptor, adapter, capabilities }], eventIdentityPrefix: r => `${runtimeId}.${r.invocationId}` })) as WorkRuntimeFactory };
  });
  const capabilityCatalog = createStaticRuntimeCapabilityCatalog(routes.map(({ runtimeId }) => ({ runtimeId, contractVersion: 2,
    providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: ['fs.read'], isolationModes: ['trusted_project'] })));
  const context = { capabilityCatalog, workspaceRoots: {}, reader: () => undefined, commitCommandIdentity: vi.fn(),
    executionConfiguration: () => snapshot, effectiveSettings: () => { throw new Error('mutable settings forbidden'); } };
  const credentials = { inspect: vi.fn(), assertReady: vi.fn(async () => { if (!valid) throw new Error('credential_revoked'); }) };
  const factory = createProductionHarnessFactory({ routes, credentials });
  const assembly = factory(context);
  const registry = createStaticRuntimeRegistry(assembly.entries, capabilityCatalog);
  function request(runtime = 'pi', harness: Record<string, unknown> = {}) {
    const payload = { schemaVersion: 2 as const, harness: { runtime, ...harness } };
    const raw = { payload, sources: {} };
    snapshot = { ...raw, digest: computeExecutionConfigurationDigest(raw) };
    return piRequest({ strategy: { runtime, provider: 'provider', model: 'model', credentialRef: 'credential://test/provider' } });
  }
  return { context, routes, capabilityCatalog, assembly, registry, starts, inputs, credentials, request, revoke: () => { valid = false; }, setSnapshot: (v: ExecutionConfigurationSnapshot | undefined) => { snapshot = v; } };
}

describe('F-011 production Harness assembly', () => {
  it.each(['pi', 'codex', 'claude-cli'])('routes %s through registered adapters and credential/startup gates', async runtime => {
    const h = fixture(), r = h.request(runtime), adapter = h.registry.resolve(runtime)!.harness!;
    const prepared = await adapter.prepare(r);
    expect(h.inputs).toEqual([r]);
    expect(h.starts).not.toHaveBeenCalled();
    await adapter.start(prepared);
    expect(h.credentials.assertReady).toHaveBeenCalledTimes(2);
    expect(h.starts).toHaveBeenCalledOnce();
    expect(h.assembly.eventIdentityPrefix(r)).toBe(`${runtime}.${r.invocationId}`);
  });
  it('rejects permissions/configuration expansion before adapter preparation', async () => {
    const h = fixture(), r = h.request('codex', { timeoutMs: 2000 });
    await expect(h.registry.resolve('codex')!.harness!.prepare(r)).rejects.toMatchObject({ reason: 'timeout_expansion' });
    expect(h.inputs).toHaveLength(0);
    expect(h.starts).not.toHaveBeenCalled();
  });
  it('rechecks revocation immediately before launch', async () => {
    const h = fixture(), r = h.request(), a = h.registry.resolve('pi')!.harness!;
    const p = await a.prepare(r); h.revoke();
    await expect(a.start(p)).rejects.toThrow('credential_revoked');
    expect(h.starts).not.toHaveBeenCalled();
  });
  it('requires frozen inputs for native runtimes, preserving legacy Pi only', async () => {
    const h = fixture(), r = h.request('codex'); h.setSnapshot(undefined);
    await expect(h.registry.resolve('codex')!.harness!.prepare(r)).rejects.toMatchObject({ reason: 'production_harness_configuration_missing' });
    const pi = h.request(); h.setSnapshot(undefined);
    await h.registry.resolve('pi')!.harness!.prepare(pi);
    expect(h.inputs).toEqual([pi]);
  });
  it('passes detached launch controls without Core retry/fallback fields', () => {
    const h = fixture(), r = h.request('codex', { timeoutMs: 1000, locale: 'zh-CN',
      retry: { attempts: 3, backoffMs: 10 }, fallback: { strategies: [{ runtime: 'pi', provider: 'provider', model: 'model' }] } });
    const launch = productionHarnessLaunchSettings(h.context, r)!;
    expect(launch).toEqual({ runtime: 'codex', timeoutMs: 1000, locale: 'zh-CN' });
    expect(Object.isFrozen(launch)).toBe(true);
    expect(r.strategy).not.toHaveProperty('fallback');
  });
  it('narrows the actual launch deadline and preserves identity and process controls', async () => {
    const h = fixture(), original = h.request('codex', { timeoutMs: 1000 });
    const r = { ...original, limits: { ...original.limits, timeoutMs: 5000 } };
    const bounded = await h.assembly.prepareRequest!(r);
    expect(bounded.limits.timeoutMs).toBe(1000);
    expect(bounded.owner).toEqual(r.owner);
    expect(bounded.identity).toEqual(r.identity);
    expect(r.limits.timeoutMs).toBe(5000);
    await h.registry.resolve('codex')!.harness!.prepare(bounded);
    expect(h.inputs[0]!.limits.timeoutMs).toBe(1000);
  });
  it('rejects changed frozen configuration before start', async () => {
    const h = fixture(), r = h.request(), a = h.registry.resolve('pi')!.harness!;
    const prepared = await a.prepare(r);
    h.request('pi', { locale: 'zh-CN' });
    await expect(a.start(prepared)).rejects.toMatchObject({ reason: 'production_harness_configuration_drift' });
    expect(h.starts).not.toHaveBeenCalled();
  });
  it('rejects request tampering before start even when strategy stays unchanged', async () => {
    const h = fixture(), r = h.request(), a = h.registry.resolve('pi')!.harness!;
    const p = await a.prepare(r);
    const changed = { ...p, request: { ...p.request, invocationId: 'foreign-invocation' } };
    await expect(a.start(changed)).rejects.toThrow();
    expect(h.starts).not.toHaveBeenCalled();
  });
  it('refuses unknown/foreign routes and unsupported permissions before launch', async () => {
    const h = fixture(), r = h.request('codex');
    const a = h.registry.resolve('codex')!.harness!;
    await expect(a.prepare({ ...r, permissions: { ...r.permissions, grants: ['write'] } })).rejects.toMatchObject({ reason: 'permission_expansion' });
    await expect(a.prepare({ ...r, strategy: { ...r.strategy, runtime: 'claude-cli' } })).rejects.toThrow();
    expect(h.registry.resolve('foreign')).toBeUndefined();
    expect(h.inputs).toHaveLength(0);
    expect(h.starts).not.toHaveBeenCalled();
  });
  it('retains legacy Pi first-send delivery through its explicit bridge', async () => {
    const h = fixture(), source = { start: vi.fn(async () => ({
      events: { async *[Symbol.asyncIterator]() {} },
      result: Promise.resolve({ schemaVersion: 1 as const, terminal: 'completed' as const, reason: null, exitCode: 0, signal: null, durationMs: 0, usage: null, lastEventSequence: null }),
      stopped: Promise.resolve({ schemaVersion: 1 as const, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null }),
      cancel: async () => ({ accepted: true, reason: null }),
      stop: async () => ({ schemaVersion: 1 as const, confirmed: true, checkedAtUtc: new Date().toISOString(), detail: null }),
      usage: async () => null,
    })) };
    const descriptor = { ...h.routes[0]!.factory(h.context).entries[0]!.descriptor, contractVersion: 1 as const };
    const catalog = createStaticRuntimeCapabilityCatalog([{ ...descriptor }]);
    const pi = createProductionHarnessFactory({ routes: [{ runtimeId: 'pi', factory: () => ({ entries: [{ descriptor,
      adapter: source, capabilities, bridge: createLegacyHarnessBridge({ source, capabilities, notStartedReason: 'offline_not_started' }) }], eventIdentityPrefix: r => r.invocationId }) }], credentials: h.credentials })({ ...h.context, capabilityCatalog: catalog });
    const registry = createStaticRuntimeRegistry(pi.entries, catalog);
    const a = registry.resolve('pi')!.harness!;
    const p = await a.prepare(h.request());
    const handle = await a.start(p);
    expect(source.start).not.toHaveBeenCalled();
    expect(await handle.send()).toMatchObject({ accepted: true });
    expect(await handle.result).toMatchObject({ terminal: 'completed' });
    expect(source.start).toHaveBeenCalledOnce();
  });
  it('default production bootstrap does not advertise or fake unavailable native installations', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'f011-production-')));
    try {
      const options = await productionHarnessOptions(root);
      expect(options.capabilityCatalog!.resolve('codex')).toBeUndefined();
      expect(options.capabilityCatalog!.resolve('claude-cli')).toBeUndefined();
      expect(options.workRuntimeFactory).toBeUndefined();
    } finally { rmSync(root, { recursive: true }); }
  });

});

// Transport integration only: this controlled Node executable is not a vendor
// capability probe and cannot establish Codex/Claude production auth or sandbox proof.
describe('F-011 isolated CLI transport integration', () => {
  it.each(['normal', 'timeout', 'cancel'] as const)('uses temporary Git worktree and bounded registered process: %s', async mode => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'f011-cli-')));
    const repo = join(root, 'repo'), cwd = join(root, 'worktree'), cli = join(root, 'no-model.mjs');
    mkdirSync(repo);
    execFileSync('/usr/bin/git', ['init', '--quiet', repo]);
    execFileSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=offline', '-c', 'user.email=offline@example.invalid', 'commit', '--allow-empty', '-qm', 'offline']);
    execFileSync('/usr/bin/git', ['-C', repo, 'worktree', 'add', '--quiet', '--detach', cwd, 'HEAD']);
    writeFileSync(cli, `let input=''; for await (const bytes of process.stdin) input+=bytes;
if(process.argv[2]==='normal') console.log(JSON.stringify({cwd:process.cwd(),arg:process.argv[2],input,allowed:process.env.F011_ALLOWED,home:process.env.HOME,path:process.env.PATH}));
else {console.log('ready');setInterval(()=>{},1000);}
`);
    const port = createCommandProcessAdapter({ stopGraceMs: 100, stopConfirmMs: 2000 });
    let processHandle: Awaited<ReturnType<typeof port.start>> | undefined;
    let stopped = false;
    let startCount = 0;
    try {
      const h = fixture(), r = h.request();
      const descriptor = { ...h.routes[0]!.factory(h.context).entries[0]!.descriptor, contractVersion: 1 as const };
      const source = { async start() {
        startCount++;
        processHandle = await port.start({ argv: [process.execPath, cli, mode], cwd, environment: { F011_ALLOWED: 'yes' },
          stdin: Buffer.from('approved-input'), timeoutMs: mode === 'timeout' ? 1000 : 5000, maxInputBytes: 1024, maxOutputBytes: 4096 },
          async identity => ({ launchId: identity.launchId }));
        let output = '';
        const drain = (async () => { for await (const chunk of processHandle!.output) output += Buffer.from(chunk.bytes).toString(); })();
        const result = processHandle.result.then(async result => { await drain; stopped = result.stop.confirmed; return {
          schemaVersion: 1 as const, terminal: result.reason === 'timed_out' ? 'timed_out' as const : result.reason === 'cancelled' ? 'cancelled' as const : 'completed' as const,
          reason: result.reason, exitCode: result.exitCode, signal: result.signal, durationMs: null, usage: null, lastEventSequence: null }; });
        return { events: { async *[Symbol.asyncIterator]() { await drain; if (mode === 'normal') {
            const value = JSON.parse(output);
            expect(value).toEqual({ cwd, arg: 'normal', input: 'approved-input', allowed: 'yes', path: '/usr/bin:/bin:/usr/sbin:/sbin' });
          } } }, result,
          stopped: processHandle.stopped.then(value => ({ schemaVersion: 1 as const, confirmed: value.confirmed, checkedAtUtc: new Date().toISOString(), detail: null })),
          usage: async () => null, cancel: async () => ({ ...await processHandle!.cancel(), reason: null }),
          stop: async () => { const value = await processHandle!.cancel(); const stop = await processHandle!.stopped;
            return { schemaVersion: 1 as const, confirmed: value.accepted && stop.confirmed, checkedAtUtc: new Date().toISOString(), detail: null }; } };
      } };
      const catalog = createStaticRuntimeCapabilityCatalog([descriptor]);
      const assembly = createProductionHarnessFactory({ routes: [{ runtimeId: 'pi', factory: () => ({ entries: [{ descriptor,
        adapter: source, capabilities, bridge: createLegacyHarnessBridge({ source, capabilities, notStartedReason: 'offline_not_started' }) }], eventIdentityPrefix: req => req.invocationId }) }], credentials: h.credentials })({ ...h.context, capabilityCatalog: catalog });
      const adapter = createStaticRuntimeRegistry(assembly.entries, catalog).resolve('pi')!.harness!;
      const prepared = await adapter.prepare(r);
      expect(startCount).toBe(0);
      const handle = await adapter.start(prepared);
      expect(startCount).toBe(0);
      await handle.send();
      if (mode === 'cancel') await handle.cancel();
      for await (const _event of handle.events) { /* drains independently */ }
      const result = await handle.result;
      expect(result.terminal).toBe(mode === 'normal' ? 'completed' : mode === 'timeout' ? 'timed_out' : 'cancelled');
      expect((await handle.stopped).confirmed).toBe(true);
      expect(startCount).toBe(1);
    } finally {
      if (processHandle && !stopped) { await processHandle.cancel(); stopped = (await processHandle.stopped).confirmed; }
      // Unknown stop retains all evidence and the temporary workspace.
      if (!processHandle || stopped) rmSync(root, { recursive: true });
    }
  }, 15000);
});
