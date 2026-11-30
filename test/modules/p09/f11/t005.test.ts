import { describe, expect, it } from 'vitest';
import {
  createStaticRuntimeCapabilityCatalog,
  createStaticRuntimeRegistry,
  validateHarnessStartup,
  type HarnessStartupInput,
} from '../../../../packages/core/src/index.ts';
import { CODEX_RECOVERY_CAPABILITIES } from '../../../../packages/host/src/runtime/codex-capabilities.ts';

const noopHarness = { prepare: async () => { throw new Error('not called'); }, start: async () => { throw new Error('not called'); } };
const descriptor = (runtimeId: string, permissions: string[], isolationModes: string[], inputAliases: string[] = []) => ({
  schemaVersion: 1 as const, runtimeId, contractVersion: 2 as const, adapterVersion: 'test',
  providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: permissions,
  isolationModes, inputAliases,
});

// User-facing aliases are supplied by trusted composition; adapter IDs stay unchanged.
// This injected offline catalog is not evidence that productionPiOptions registers
// Codex/Claude or that either adapter has usable credentials. Credential diagnostics
// must consume a trusted reference/status port, never discover global credentials.
function setup() {
  const catalog = createStaticRuntimeCapabilityCatalog([
    { runtimeId: 'pi', providers: [{ providerId: 'provider', models: ['model'] }], contractVersion: 2, permissionGrants: ['read'], isolationModes: ['trusted_project'] },
    { runtimeId: 'codex', providers: [{ providerId: 'provider', models: ['model'] }], contractVersion: 2, permissionGrants: ['read'], isolationModes: ['codex_sandbox'] },
    { runtimeId: 'claude-cli', providers: [{ providerId: 'provider', models: ['model'] }], contractVersion: 2, permissionGrants: ['read'], isolationModes: ['trusted_project'] },
  ]);
  const registry = createStaticRuntimeRegistry([
    { descriptor: descriptor('pi', ['read'], ['trusted_project']), adapter: noopHarness, capabilities: { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported', permissions: { read: 'supported' }, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } } },
    { descriptor: descriptor('codex', ['read'], ['codex_sandbox'], ['codex_cli']), adapter: noopHarness, capabilities: { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported', permissions: { read: 'supported' }, isolation: { codex_sandbox: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } } },
    { descriptor: descriptor('claude-cli', ['read'], ['trusted_project'], ['claude_code']), adapter: noopHarness, capabilities: { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported', permissions: { read: 'supported' }, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } } },
  ], catalog);
  return { catalog, registry };
}

function input(overrides: Partial<HarnessStartupInput> = {}): HarnessStartupInput {
  const { catalog, registry } = setup();
  return {
    strategy: { runtime: 'pi', provider: 'provider', model: 'model' },
    harness: { runtime: 'pi_agent' },
    registry, capabilityCatalog: catalog,
    modelAllowlist: { ready: true, models: { pi: { provider: ['model'] }, codex: { provider: ['model'] }, 'claude-cli': { provider: ['model'] } } },
    authorization: { grants: ['read'], isolation: 'trusted_project', timeoutMs: 10_000, toolTimeoutMs: 5_000, codemode: false, allowedCommands: ['git'] },
    ...overrides,
  };
}

describe('P09 F-005 harness startup validation', () => {
  it('validates Pi alias, Codex and Claude through trusted registry and explicit model allowlist', () => {
    for (const runtime of ['pi_agent', 'codex_cli', 'claude_code'] as const) {
      const result = validateHarnessStartup(input({
        harness: { runtime }, strategy: { runtime, provider: 'provider', model: 'model' },
        authorization: { grants: ['read'], isolation: runtime === 'codex_cli' ? 'codex_sandbox' : 'trusted_project', timeoutMs: 10_000, toolTimeoutMs: 5_000, codemode: false, allowedCommands: ['git'] },
      }));
      expect(result.structure.ok && result.compatibility.ok && result.startup.ok).toBe(true);
      expect(result.resolvedRuntime).toBe({ pi_agent: 'pi', codex_cli: CODEX_RECOVERY_CAPABILITIES.runtimeId, claude_code: 'claude-cli' }[runtime]);
    }
  });

  it('keeps aliases out of the canonical registry and fails closed without trusted alias metadata', () => {
    const { registry } = setup();
    expect(registry.resolve('codex_cli')).toBeUndefined();
    expect(registry.resolve('claude_code')).toBeUndefined();
    expect(registry.resolveInput!('codex_cli')?.runtimeId).toBe(CODEX_RECOVERY_CAPABILITIES.runtimeId);
    expect(registry.resolveInput!('claude_code')?.runtimeId).toBe('claude-cli');
    const canonicalOnly = { resolve: registry.resolve.bind(registry) };
    expect(validateHarnessStartup(input({ registry: canonicalOnly, harness: { runtime: 'codex_cli' } })).compatibility)
      .toMatchObject({ ok: false, reason: 'unknown_runtime' });
    expect(validateHarnessStartup(input({ harness: { runtime: 'codex_cli' },
      strategy: { runtime: 'codex_cli', provider: 'other-provider', model: 'model' } })).compatibility.ok).toBe(false);
  });

  it('rejects duplicate trusted aliases instead of selecting an arbitrary Runtime', () => {
    const { catalog } = setup();
    expect(() => createStaticRuntimeRegistry([
      { descriptor: descriptor('pi', ['read'], ['trusted_project'], ['pi_agent']), adapter: noopHarness },
    ], catalog)).toThrow('duplicate_input_alias');
  });

  it('rejects unknown runtime, model allowlist gaps, permission expansion and unsupported explicit capability', () => {
    expect(validateHarnessStartup(input({ harness: { runtime: 'missing' }, strategy: { runtime: 'missing', provider: 'provider', model: 'model' } })).compatibility).toMatchObject({ ok: false, reason: 'unknown_runtime' });
    expect(validateHarnessStartup(input({ modelAllowlist: { ready: true, models: { pi: { provider: ['other'] } } } })).startup).toMatchObject({ ok: false, reason: 'model_not_allowlisted' });
    expect(validateHarnessStartup(input({ authorization: { grants: ['read', 'write'], isolation: 'trusted_project', timeoutMs: 10_000, codemode: false, allowedCommands: ['git'] } })).startup).toMatchObject({ ok: false, reason: 'permission_expansion' });
    expect(validateHarnessStartup(input({ authorization: { grants: ['read'], isolation: 'trusted_project', timeoutMs: 5_000, toolTimeoutMs: 5_000, codemode: false, allowedCommands: ['git'] }, harness: { runtime: 'pi_agent', timeoutMs: 10_000 } })).startup).toMatchObject({ ok: false, reason: 'timeout_expansion' });
    expect(validateHarnessStartup(input({ harness: { runtime: 'pi_agent', allowedCommands: ['npm'] } })).startup).toMatchObject({ ok: false, reason: 'command_expansion' });
    expect(validateHarnessStartup(input({ harness: { runtime: 'pi_agent', sandbox: 'strong_sandbox' } })).startup).toMatchObject({ ok: false, reason: 'unsupported_capability' });
  });

  it('rejects an unready allowlist and unsafe executable/cwd inputs without invoking an adapter', () => {
    expect(validateHarnessStartup(input({ modelAllowlist: { ready: false, models: {} } })).startup).toMatchObject({ ok: false, reason: 'model_allowlist_unready' });
    expect(validateHarnessStartup(input({ harness: { runtime: 'pi_agent', allowedCommands: ['/tmp/anything'] } })).startup).toMatchObject({ ok: false, reason: 'executable_forbidden' });
  });
});
