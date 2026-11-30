import { selectTaskStrategy, validateTaskExecutionConfig } from './task-strategy-selection.js';
import { mergeEffectiveSettings, type MergeEffectiveSettingsInput, type EffectiveSource } from './effective-settings.js';
import { DEFAULT_TASK_MAX_CODE_ATTEMPTS } from '../ports/execution-budget.js';
import { DEFAULT_WORK_TIME_LIMIT_MS, DEFAULT_TOOL_TIME_LIMIT_MS } from '../ports/execution-time-limits.js';
import { StorageError } from '../ports/errors.js';
import { computeExecutionConfigurationDigest, type ExecutionConfigurationSnapshot } from '../ports/execution-input-prepare.js';
import type { ExecutionInputPreparationView } from '../ports/execution-input-prepare.js';
import type { TaskRecord, FeatureRecord } from '../ports/plan-store.js';

type BoundaryTask = Pick<TaskRecord, 'executionConfig' | 'configSource' | 'configSourceKey' | 'complexity'>
  & Partial<Pick<TaskRecord, 'id' | 'projectId' | 'featureId' | 'revision'>>;
type BoundaryFeature = Pick<FeatureRecord, 'id' | 'projectId' | 'phaseId'>;

/** Project row and ancestor identities come from the same trusted read view. */
export function taskEffectiveSettingsInput(task: BoundaryTask,
  settings: ExecutionInputPreparationView['settings'], feature?: BoundaryFeature): MergeEffectiveSettingsInput {
  if (!task.id || !task.projectId || !task.featureId) return { ...settings };
  if (feature && (feature.id !== task.featureId || feature.projectId !== task.projectId)) {
    throw new StorageError('validation', 'TaskRuntimeStrategy.resolve', 'scope_identity_mismatch');
  }
  const target = { projectId: task.projectId, featureId: task.featureId, taskId: task.id,
    ...(feature?.phaseId == null ? {} : { phaseId: feature.phaseId }) };
  const project = settings.project;
  const overrides = project?.payload.objectOverrides;
  const scope = (kind: 'phase' | 'feature' | 'task', id: string | undefined) => {
    const payload = id === undefined ? undefined : overrides?.[kind]?.[id];
    return payload === undefined ? undefined : { scopeId: id, scopeRevision: project!.scopeRevision,
      projectId: task.projectId, ...(kind === 'feature' && target.phaseId ? { phaseId: target.phaseId } : {}),
      ...(kind === 'task' ? { featureId: task.featureId } : {}), payload: { schemaVersion: 2, ...payload } };
  };
  return { target,
    global: settings.global === null ? null : { ...settings.global, scopeId: 'global' },
    project: project === null ? null : { ...project, scopeId: task.projectId },
    phase: scope('phase', target.phaseId), feature: scope('feature', task.featureId), task: scope('task', task.id) };
}

/** Resolve once at each unclaimed Task boundary; running Sessions use their persisted input. */
export function resolveTaskRuntimeStrategy(task: BoundaryTask,
  settings: ExecutionInputPreparationView['settings'], feature?: BoundaryFeature) {
  const original = validateTaskExecutionConfig(task.executionConfig, 'TaskRuntimeStrategy.resolve');
  const input = taskEffectiveSettingsInput(task, settings, feature);
  const effective = mergeEffectiveSettings(input);
  const explicit = task.configSource !== 'project_default' && task.configSource !== 'global_default';
  const selected = explicit ? { executionConfig: original, configSource: task.configSource, configSourceKey: task.configSourceKey }
    : selectTaskStrategy({ ...input, complexity: task.complexity });
  const next = selected.executionConfig;
  const previous = original.harness;
  let harness = next.harness === undefined ? undefined : structuredClone(next.harness);
  if (harness !== undefined) {
    if ((previous?.allowedCommands !== undefined && (harness.allowedCommands === undefined
        || harness.allowedCommands.some(command => !previous.allowedCommands!.includes(command))))
      || (previous?.codemode === false && harness.codemode !== false)
      || (previous?.sandbox !== undefined && harness.sandbox !== previous.sandbox)) {
      throw new StorageError('validation', 'TaskRuntimeStrategy.resolve', 'authorization_expansion_requires_reapplication');
    }
    if (previous?.timeoutMs !== undefined) harness = { ...harness, timeoutMs: Math.min(previous.timeoutMs, harness.timeoutMs ?? previous.timeoutMs) };
  } else if (previous !== undefined) {
    // Removing a default Harness must not remove its authorization restrictions.
    harness = { runtime: next.runtime,
      ...(previous.allowedCommands === undefined ? {} : { allowedCommands: [...previous.allowedCommands] }),
      ...(previous.codemode === undefined ? {} : { codemode: previous.codemode }),
      ...(previous.sandbox === undefined ? {} : { sandbox: previous.sandbox }),
      ...(previous.timeoutMs === undefined ? {} : { timeoutMs: previous.timeoutMs }) };
  }
  const locale = harness?.locale ?? (effective.localeSource === undefined ? undefined : effective.locale);
  if (locale !== undefined) harness = { ...(harness ?? { runtime: next.runtime }), locale };
  const narrow = (old: number | undefined, current: number | undefined, fallback: number) =>
    old === undefined && current === undefined ? undefined : Math.min(old ?? fallback, current ?? old ?? fallback);
  const maxCodeAttempts = narrow(original.maxCodeAttempts, effective.policies.executionLimits?.value.maxCodeAttempts, DEFAULT_TASK_MAX_CODE_ATTEMPTS);
  const workTimeoutMs = narrow(original.workTimeoutMs, effective.policies.executionLimits?.value.workTimeoutMs, DEFAULT_WORK_TIME_LIMIT_MS);
  const toolTimeoutMs = narrow(original.toolTimeoutMs, effective.policies.executionLimits?.value.toolTimeoutMs, DEFAULT_TOOL_TIME_LIMIT_MS);
  if (harness?.timeoutMs !== undefined) harness = { ...harness, timeoutMs: Math.min(harness.timeoutMs, workTimeoutMs ?? DEFAULT_WORK_TIME_LIMIT_MS) };
  const { maxCodeAttempts: _attempts, workTimeoutMs: _work, toolTimeoutMs: _tool, harness: _harness, ...routing } = next;
  const harnessFallback = harness?.fallback;
  const fallbackPolicy = routing.fallbackPolicy ?? (harnessFallback?.policy === undefined ? undefined : {
    ...(harnessFallback.policy === 'on_quota' || harnessFallback.policy === 'always' ? { onQuotaBlocked: 'switch' as const } : {}),
    ...(harnessFallback.policy === 'on_transient' || harnessFallback.policy === 'always' ? {
      onTransientConnection: 'switch' as const, onTransientServer: 'switch' as const,
    } : {}),
    ...(harnessFallback.policy === 'on_authentication' || harnessFallback.policy === 'always' ? { onAuthentication: 'switch' as const } : {}),
  });
  const fallbacks = routing.fallbacks ?? harnessFallback?.strategies;
  return { ...selected, executionConfig: { ...routing,
    ...(fallbacks === undefined ? {} : { fallbacks: structuredClone(fallbacks) }),
    ...(fallbackPolicy === undefined ? {} : { fallbackPolicy }),
    ...(maxCodeAttempts === undefined ? {} : { maxCodeAttempts }),
    ...(workTimeoutMs === undefined ? {} : { workTimeoutMs }),
    ...(toolTimeoutMs === undefined ? {} : { toolTimeoutMs }),
    ...(harness === undefined ? {} : { harness }),
  } };
}

/** Freeze only the selected route and applicable execution policy, never sibling overrides. */
export function resolveTaskConfigurationSnapshot(task: BoundaryTask, settings: ExecutionInputPreparationView['settings'],
  feature?: BoundaryFeature, selected = resolveTaskRuntimeStrategy(task, settings, feature)): ExecutionConfigurationSnapshot {
  const effective = mergeEffectiveSettings(taskEffectiveSettingsInput(task, settings, feature));
  const sources: Record<string, ExecutionConfigurationSnapshot['sources'][string]> = {};
  const captureSource = (key: string, source: EffectiveSource | undefined) => {
    if (source === undefined) return;
    sources[key] = { scopeType: source.scopeType ?? (source.kind === 'global_default' ? 'global' : 'project'),
      scopeId: source.scopeId ?? (source.kind === 'global_default' ? 'global' : task.projectId ?? 'project'),
      sourceKey: source.sourceKey, scopeRevision: source.scopeRevision };
  };
  const explicit = task.configSource !== 'project_default' && task.configSource !== 'global_default';
  const entry = task.complexity == null ? effective.strategies.defaultStrategy
    : effective.strategies.modelMap[task.complexity] ?? effective.strategies.defaultStrategy;
  if (!explicit) captureSource('strategy', entry?.source);
  else sources.strategy = { scopeType: 'task', scopeId: task.id ?? 'task',
    sourceKey: task.configSourceKey ?? task.configSource, scopeRevision: task.revision ?? 1 };
  captureSource('harness', effective.harness?.source);
  captureSource('locale', effective.localeSource);
  if (explicit && task.executionConfig.harness !== undefined && selected.executionConfig.harness !== undefined) {
    sources.harness = { ...sources.strategy!, sourceKey: 'executionConfig.harness' };
    if (selected.executionConfig.harness.locale !== undefined) sources.locale = { ...sources.strategy!, sourceKey: 'executionConfig.harness.locale' };
  }
  const policies = Object.fromEntries((['piAgent', 'piExecution', 'securityPolicy'] as const).flatMap(key => {
    const section = effective.policies[key];
    captureSource(key, section?.source);
    return section === undefined ? [] : [[key, section.value]];
  }));
  captureSource('executionLimits', effective.policies.executionLimits?.source);
  const payload = { schemaVersion: 2 as const,
    ...(selected.executionConfig.harness === undefined ? {} : { harness: selected.executionConfig.harness }),
    ...(effective.locale === undefined ? {} : { locale: selected.executionConfig.harness?.locale ?? effective.locale }),
    policies: { ...policies, executionLimits: {
      ...(selected.executionConfig.maxCodeAttempts === undefined ? {} : { maxCodeAttempts: selected.executionConfig.maxCodeAttempts }),
      ...(selected.executionConfig.workTimeoutMs === undefined ? {} : { workTimeoutMs: selected.executionConfig.workTimeoutMs }),
      ...(selected.executionConfig.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: selected.executionConfig.toolTimeoutMs }),
    } } };
  return structuredClone({ payload, sources, digest: computeExecutionConfigurationDigest({ payload, sources }) });
}
