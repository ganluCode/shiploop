import { expect, it } from 'vitest';
import { resolveTaskRuntimeStrategy } from '../../../../packages/core/src/application/task-runtime-strategy.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { createStaticRuntimeRegistry, resolveRuntimeInput } from '../../../../packages/core/src/ports/runtime-registry.ts';

const oldRoute = { runtime: 'pi', provider: 'old', model: 'old-model', credentialRef: 'credential://pi/old' };
const newRoute = { runtime: 'pi', provider: 'new', model: 'new-model', credentialRef: 'credential://pi/new' };
const task = { executionConfig: { schemaVersion: 2 as const, ...oldRoute, workTimeoutMs: 120000 },
  configSource: 'project_default', configSourceKey: 'defaultStrategy', complexity: null };

it('在后续认领边界选择新完整路由，同时保留原有预算限制和显式覆盖', () => {
  const settings = { global: null, project: { scopeRevision: 2, payload: { schemaVersion: 2 as const,
    strategies: { defaultStrategy: newRoute }, policies: { executionLimits: { workTimeoutMs: 240000 } } } } };
  const frozen = resolveTaskRuntimeStrategy(task, { global: null, project: { scopeRevision: 1,
    payload: { schemaVersion: 2, strategies: { defaultStrategy: oldRoute } } } });
  expect(resolveTaskRuntimeStrategy(task, settings).executionConfig).toEqual({ schemaVersion: 2, ...newRoute, workTimeoutMs: 120000 });
  expect(resolveTaskRuntimeStrategy({ ...task, configSource: 'task_edit' }, settings).executionConfig).toEqual(task.executionConfig);
  expect(frozen.executionConfig).toEqual(task.executionConfig);
});

it('旧 Pi 注册使用真实 pi 标识，别名可解析且未知 runtime 被拒绝', () => {
  const catalog = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'pi', providers: [{ providerId: 'old' }] }]);
  const registry = createStaticRuntimeRegistry([{ descriptor: { schemaVersion: 1, runtimeId: 'pi', contractVersion: 1,
    adapterVersion: '1', providers: [{ providerId: 'old' }], permissionGrants: [], isolationModes: ['trusted_project'] },
    adapter: { start: async () => { throw new Error('unused'); } } }], catalog);
  expect(resolveRuntimeInput('pi_agent', registry).resolvedRuntime).toBe('pi');
  expect(() => resolveRuntimeInput('unknown', registry)).toThrow();
});
