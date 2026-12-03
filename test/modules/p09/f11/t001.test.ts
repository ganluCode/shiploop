import { describe, expect, it } from 'vitest';
import {
  SETTINGS_SCHEMA_VERSION,
  validateSettingsPayload,
} from '../../../../packages/core/src/ports/settings-schema.ts';
import {
  selectTaskStrategy,
  validateTaskExecutionConfig,
} from '../../../../packages/core/src/application/task-strategy-selection.ts';
import {
  createStaticRuntimeCapabilityCatalog,
} from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import {
  createStaticRuntimeRegistry,
  resolveRuntimeInput,
} from '../../../../packages/core/src/ports/runtime-registry.ts';

const context = { operation: 'p09.f11.t001', entity: { type: 'global_settings' as const, id: 'global' } };
const harness = {
  runtime: 'pi_agent',
  provider: 'wlb',
  model: 'gpt-6.1-terra',
  credentialRef: 'credential://pi/wlb',
  sandbox: 'trusted_project',
  allowedCommands: ['git', 'npm'],
  timeout: { ms: 600_000 },
  retry: { attempts: 2, backoffMs: 1_000 },
  fallback: { strategies: [{ runtime: 'pi_agent', provider: 'zai-coding-cn', model: 'glm-5.3', credentialRef: 'credential://pi/zai' }], policy: 'on_transient' },
  codemode: true,
  locale: 'zh-CN',
};

function expectValidation(fn: () => unknown, field: string): void {
  expect(fn).toThrowError(expect.objectContaining({ details: expect.objectContaining({ field }) }));
}

describe('P09-11 F-001 Harness configuration contract', () => {
  it('accepts the optional harness structure and returns an independent normalized copy', () => {
    const payload = validateSettingsPayload({ schemaVersion: 2, harness }, context);
    expect(payload.harness).toMatchObject({ runtime: 'pi_agent', timeoutMs: 600_000, retry: { attempts: 2, backoffMs: 1_000 } });
    expect(payload.harness).not.toBe(harness);
    expect(payload.harness?.fallback?.strategies).not.toBe(harness.fallback.strategies);
  });

  it('accepts legacy v2 Pi strategy and preserves omitted harness behavior', () => {
    const payload = validateSettingsPayload({ schemaVersion: SETTINGS_SCHEMA_VERSION, strategies: { defaultStrategy: { runtime: 'pi', provider: 'p', model: 'm' } } }, context);
    expect(payload.harness).toBeUndefined();
    const selected = selectTaskStrategy({ project: { scopeRevision: 1, payload }, complexity: null });
    expect(selected.executionConfig.runtime).toBe('pi');
  });

  it.each([
    ['payload.harness.runtime', { ...harness, runtime: '' }],
    ['payload.harness.timeout.ms', { ...harness, timeout: { ms: 0 } }],
    ['payload.harness.allowedCommands[0]', { ...harness, allowedCommands: ['git;rm'] }],
    ['payload.harness.credentialRef', { ...harness, credentialRef: 'https://u:secret@example.test' }],
    ['payload.harness', { ...harness, secret: 'plaintext' }],
  ])('rejects invalid values with field location: %s', (field, value) => {
    expectValidation(() => validateSettingsPayload({ schemaVersion: 2, harness: value }, context), field);
  });

  it('maps timeout and retry into the Task snapshot without mutating the source', () => {
    const payload = validateSettingsPayload({ schemaVersion: 2, harness }, context);
    const selected = selectTaskStrategy({
      project: { scopeRevision: 3, payload: { schemaVersion: 2, strategies: { defaultStrategy: { runtime: 'pi', provider: 'p', model: 'm' } }, harness: payload.harness } },
    });
    expect(selected.executionConfig.harness?.timeoutMs).toBe(600_000);
    expect(selected.executionConfig.harness?.retry).toEqual({ attempts: 2, backoffMs: 1_000 });
    expect(selected.executionConfig.harness).not.toBe(payload.harness);
    expect(validateTaskExecutionConfig(selected.executionConfig, 'p09.f11.validate')).toEqual(selected.executionConfig);
  });

  it('resolves pi_agent to the existing pi registration and keeps input diagnostics', () => {
    const catalog = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'pi', providers: [{ providerId: 'p' }] }]);
    const adapter = { start: async () => { throw new Error('unused'); } };
    const registry = createStaticRuntimeRegistry([{ descriptor: { schemaVersion: 1, runtimeId: 'pi', contractVersion: 1, adapterVersion: '1', providers: [{ providerId: 'p' }], permissionGrants: [], isolationModes: ['trusted_project'] }, adapter }], catalog);
    expect(resolveRuntimeInput('pi_agent', registry)).toEqual({ inputRuntime: 'pi_agent', resolvedRuntime: 'pi' });
    expect(resolveRuntimeInput('pi', registry)).toEqual({ inputRuntime: 'pi', resolvedRuntime: 'pi' });
  });
});
