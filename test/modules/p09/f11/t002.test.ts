import { describe, expect, it } from 'vitest';
import { mergeEffectiveSettings } from '../../../../packages/core/src/application/effective-settings.js';
import { selectTaskStrategy, selectPlanningPurposeStrategy } from '../../../../packages/core/src/application/task-strategy-selection.js';

const strategy = (model: string) => ({ runtime: 'pi', provider: 'p', model });
const scope = (scopeId: string, model: string, extra = {}) => ({ scopeId, scopeRevision: 3,
  payload: { schemaVersion: 2, strategies: { defaultStrategy: strategy(model), modelMap: { low: strategy(model) } } }, ...extra });
const target = { projectId: 'p', phaseId: 'ph', featureId: 'f', taskId: 't' };
const layers = () => ({ target, global: scope('global', 'g'), project: scope('p', 'p'),
  phase: scope('ph', 'ph', { projectId: 'p' }), feature: scope('f', 'f', { projectId: 'p', phaseId: 'ph' }),
  task: scope('t', 't', { projectId: 'p', featureId: 'f' }) });

describe('F-002 layered effective configuration', () => {
  it('rejects contradictory association metadata even on optional ancestors', () => {
    expect(() => mergeEffectiveSettings({ ...layers(), task: { ...layers().task, phaseId: 'other-phase' } })).toThrow();
    expect(() => mergeEffectiveSettings({ ...layers(), project: { ...layers().project, projectId: 'other-project' } })).toThrow();
    expect(() => mergeEffectiveSettings({ ...layers(), global: { ...layers().global, featureId: 'foreign' } })).toThrow();
  });
  it('round-trips layered sources through the real strict Host response entry', async () => {
    const { validateAppQueryResponse } = await import('../../../../packages/host/src/client/app-wire.js');
    const result = mergeEffectiveSettings({ ...layers(), task: { ...layers().task, payload: {
      schemaVersion: 2, harness: { runtime: 'pi', locale: 'en-US' },
      policies: { executionLimits: { envAllowlist: [] } },
    } } });
    expect(validateAppQueryResponse('settings.project.effective', result)).toEqual(result);
    const entry = result.strategies.defaultStrategy!;
    const bad = { ...result, strategies: { ...result.strategies,
      defaultStrategy: { ...entry, source: { ...entry.source, scopeRevision: 0 } } } };
    expect(() => validateAppQueryResponse('settings.project.effective', bad)).toThrow();
  });
  it('preserves legacy two-scope selection when optional layered keys are absent', () => {
    const global = { scopeRevision: 1, payload: { schemaVersion: 2, strategies: {
      defaultStrategy: strategy('legacy'), purposeStrategies: { planner: strategy('legacy-planner') },
    } } };
    expect(selectTaskStrategy({ global, complexity: 'low' }).executionConfig.model).toBe('legacy');
    expect(selectPlanningPurposeStrategy({ global }).strategy.model).toBe('legacy-planner');
    expect(selectTaskStrategy({ global, taskEdit: strategy('edited') }).executionConfig.model).toBe('edited');
    expect(mergeEffectiveSettings({ global, phase: undefined, feature: null, task: undefined }))
      .toEqual(mergeEffectiveSettings({ global }));
  });
  it('merges all five scopes and restores inheritance after removal', () => {
    const input = layers();
    for (const [removed, expected] of [[[], 't'], [['task'], 'f'], [['task', 'feature'], 'ph'],
      [['task', 'feature', 'phase'], 'p'], [['task', 'feature', 'phase', 'project'], 'g']] as const) {
      const copy: Record<string, unknown> = { ...input };
      for (const key of removed) delete copy[key];
      expect(mergeEffectiveSettings(copy).strategies.modelMap.low?.strategy.model).toBe(expected);
    }
  });
  it('reports stable identity, revision and key for each strategy, policy and locale', () => {
    const input = layers();
    input.task.payload = { schemaVersion: 2, strategies: { defaultStrategy: strategy('t'), modelMap: { low: strategy('t') } } };
    const result = mergeEffectiveSettings(input);
    expect(result.strategies.modelMap.low?.source).toMatchObject({ scopeType: 'task', scopeId: 't', scopeRevision: 3, sourceKey: 'modelMap.low' });
    expect(result.resolution).toBe('current_defaults');
    expect(mergeEffectiveSettings({ global: { ...scope('global', 'g'), payload: { schemaVersion: 2, locale: 'en-US' } } }).localeSource)
      .toMatchObject({ scopeType: 'global', scopeId: 'global', sourceKey: 'locale', scopeRevision: 3 });
  });
  it('keeps complexity and planner purpose routing', () => {
    const input = { ...layers(), task: { ...layers().task, payload: { schemaVersion: 2,
      strategies: { defaultStrategy: strategy('default'), modelMap: {
        low: strategy('low'), medium: strategy('medium'), high: strategy('high'),
      }, purposeStrategies: { planner: strategy('planner'), judge: strategy('judge'), review: strategy('review') } } } } };
    for (const complexity of ['low', 'medium', 'high']) {
      expect(selectTaskStrategy({ ...input, complexity }).executionConfig.model).toBe(complexity);
    }
    for (const complexity of [undefined, null]) {
      expect(selectTaskStrategy({ ...input, complexity }).executionConfig.model).toBe('default');
    }
    expect(selectPlanningPurposeStrategy(input).strategy.model).toBe('planner');
    expect(selectPlanningPurposeStrategy(layers()).strategy.model).toBe('t');
    const effective = mergeEffectiveSettings(input);
    for (const purpose of ['planner', 'judge', 'review'] as const) {
      expect(effective.strategies.purposeStrategies[purpose]?.source).toEqual({
        kind: 'project_default', scopeType: 'task', scopeId: 't', scopeRevision: 3, sourceKey: `purposeStrategies.${purpose}`,
      });
    }
  });
  it('compares all explicit sources after normalization without depending on object key order', () => {
    const explicit = strategy('explicit');
    const input = { ...layers(), task: { ...layers().task, explicitStrategy: explicit } };
    const reordered = { model: explicit.model, provider: explicit.provider, runtime: explicit.runtime };
    expect(selectTaskStrategy({ ...input, userOverride: reordered, taskEdit: explicit }).executionConfig.model).toBe('explicit');
    for (const overrides of [
      { userOverride: strategy('a'), taskEdit: strategy('b') },
      { userOverride: explicit, taskEdit: strategy('b') },
      { userOverride: strategy('b'), taskEdit: explicit },
    ]) expect(() => selectTaskStrategy({ ...input, ...overrides })).toThrow(/task_explicit_strategy_conflict/);
    expect(() => selectTaskStrategy({ ...input, userOverride: { runtime: 'pi' } })).toThrow();
  });
  it('accepts deep-frozen inputs and never resolves missing Phase by inference', () => {
    const freeze = (value: unknown): void => {
      if (value !== null && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
      }
    };
    const input = layers();
    freeze(input);
    expect(selectTaskStrategy(input).executionConfig.model).toBe('t');
    const { phase: _phase, task: _task, ...withoutPhase } = input;
    const isolated = { ...withoutPhase, target: { projectId: 'p', featureId: 'f' },
      feature: { ...input.feature, phaseId: undefined, payload: { schemaVersion: 2 } } };
    expect(mergeEffectiveSettings(isolated).strategies.defaultStrategy?.strategy.model).toBe('p');
  });
  it('Task explicit strategy wins routing; inconsistent explicit sources conflict', () => {
    const input = layers();
    const task = { ...input.task, explicitStrategy: strategy('explicit') };
    expect(selectTaskStrategy({ ...input, task, complexity: 'low' }).executionConfig.model).toBe('explicit');
    expect(() => selectTaskStrategy({ ...input, task, userOverride: strategy('other') })).toThrow(/task_explicit_strategy_conflict/);
    expect(selectTaskStrategy({ ...input, task, userOverride: strategy('explicit') }).executionConfig.model).toBe('explicit');
    expect(selectTaskStrategy({ ...input, taskEdit: strategy('edited') }).configSource).toBe('user_override');
  });
  it('rejects cross-object and missing-parent scope inputs', () => {
    expect(() => mergeEffectiveSettings({ ...layers(), feature: scope('other', 'x', { projectId: 'p', phaseId: 'ph' }) })).toThrow();
    expect(() => mergeEffectiveSettings({ ...layers(), task: scope('t', 'x', { projectId: 'other', featureId: 'f' }) })).toThrow();
    expect(() => mergeEffectiveSettings({ ...layers(), target: { ...target, phaseId: undefined } })).toThrow();
    const { phase: _phase, ...input } = layers();
    expect(mergeEffectiveSettings({ ...input, target: { ...target, phaseId: undefined }, feature: scope('f', 'f', { projectId: 'p' }) }).configured).toBe(true);
  });
  it('replaces complete identity and fallback chain, arrays and policy sections', () => {
    const input = { ...layers(), global: { ...scope('global', 'g'), payload: { schemaVersion: 2,
      strategies: { defaultStrategy: { ...strategy('g'), credentialRef: 'cred/g', fallbacks: [strategy('backup')] } },
      harness: { runtime: 'pi', allowedCommands: ['echo'] }, policies: { executionLimits: { envAllowlist: ['LANG'], maxCodeAttempts: 2 } } } },
      task: { ...layers().task, payload: { schemaVersion: 2, strategies: { defaultStrategy: strategy('new') },
        harness: { runtime: 'pi', allowedCommands: [] }, policies: { executionLimits: { envAllowlist: [] } } } } };
    const result = mergeEffectiveSettings(input);
    expect(result.strategies.defaultStrategy?.strategy).toEqual(strategy('new'));
    expect(result.harness?.value.allowedCommands).toEqual([]);
    expect(result.policies.executionLimits?.value).toEqual({ envAllowlist: [] });
    expect(result.policies.executionLimits?.source).toMatchObject({ scopeType: 'task', scopeId: 't' });
  });
  it('rejects invalid higher priority values and null, inherits empty sections', () => {
    for (const payload of [{ schemaVersion: 2, strategies: { defaultStrategy: { runtime: 'pi' } } },
      { schemaVersion: 2, policies: { executionLimits: null } }, { schemaVersion: 2, harness: { runtime: 'pi', allowedCommands: [null] } }]) {
      expect(() => mergeEffectiveSettings({ ...layers(), task: { ...layers().task, payload } })).toThrow();
    }
    expect(mergeEffectiveSettings({ ...layers(), task: { ...layers().task, payload: { schemaVersion: 2, strategies: {}, policies: { executionLimits: {} } } } })
      .strategies.defaultStrategy?.strategy.model).toBe('f');
  });
  it('is detached and leaves inputs and frozen execution copies unchanged', () => {
    const input = layers();
    const before = JSON.stringify(input);
    const copy = selectTaskStrategy(input);
    const result = mergeEffectiveSettings(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(result.strategies.defaultStrategy?.strategy).not.toBe(input.task.payload.strategies.defaultStrategy);
    input.task.payload.strategies.defaultStrategy.model = 'updated';
    expect(copy.executionConfig.model).toBe('t');
    expect(mergeEffectiveSettings({}).configured).toBe(false);
  });
});
