import { describe, expect, it } from 'vitest';
import { createConfigurationService } from '../../../../packages/core/src/application/configuration-service.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import type { StateStore } from '../../../../packages/core/src/ports/state-store.ts';
import { validateAppQueryResponse } from '../../../../packages/host/src/client/app-wire.ts';

const projectId = '11111111-1111-4111-8111-111111111111';

describe('P09 F-009 effective settings query', () => {
  it.each(['pi_agent', 'codex_cli', 'claude_code'])('identifies the project source for %s', async runtime => {
    const payload = { schemaVersion: 2 as const, strategies: { defaultStrategy: { runtime, provider: 'provider', model: 'model' } } };
    const store = {
      getProject: async () => ({ id: projectId }),
      getGlobalSettings: async () => ({ id: 'global', revision: 1, payload: { schemaVersion: 2 } }),
      getProjectSettings: async () => ({ projectId, revision: 3, payload }),
    } as unknown as StateStore;
    const service = createConfigurationService({ stateStore: store, capabilityCatalog: createStaticRuntimeCapabilityCatalog([]) });
    const effective = await service.getEffectiveSettings(projectId);
    expect(effective.strategies.defaultStrategy?.source).toMatchObject({
      scopeType: 'project', scopeId: projectId, scopeRevision: 3, sourceKey: 'defaultStrategy',
    });
    expect(validateAppQueryResponse('settings.project.effective', effective)).toEqual(effective);
    expect(() => validateAppQueryResponse('settings.project.effective', { ...effective, schemaVersion: 999 })).toThrow();
    expect(() => validateAppQueryResponse('settings.project.effective', { ...effective, token: 'synthetic-secret' })).toThrow();
  });
});
