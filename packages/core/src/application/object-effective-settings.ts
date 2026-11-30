import { mergeEffectiveSettings, type EffectiveSettings, type MergeEffectiveSettingsInput } from './effective-settings.js';
import type { QueryServiceOptions } from './query-service.js';
import { PublicError } from '../ports/commands.js';
import { requirePlainObject, rejectUnknownKeys } from '../ports/validation.js';
import { validateStableId } from '../ports/validation.js';
import { validateTaskExecutionConfig } from './task-strategy-selection.js';
import { validateConfiguredRuntimeStrategy } from '../ports/settings-schema.js';

/** Read-only owner query. Ancestors and configuration snapshots come from trusted Core ports. */
export function queryObjectEffectiveSettings(projectId: string, selector: unknown,
  reads: QueryServiceOptions['planReads'], snapshots: QueryServiceOptions['snapshots']): EffectiveSettings {
  const operation = 'settings.project.effective';
  const object = requirePlainObject(selector, { operation }, 'selector');
  const keys = ['phaseId', 'featureId', 'taskId'] as const;
  rejectUnknownKeys(object, keys, { operation }, 'selector');
  const present = keys.filter(key => object[key] !== undefined);
  if (present.length !== 1) throw new PublicError('invalid_input', operation, undefined, { details: { reason: 'scope_conflict' } });
  const key = present[0]!;
  const id = validateStableId(object[key], { operation }, key);
  const view = key === 'taskId' ? reads.readTaskStrategyReapplicationView(projectId, [id])
    : { ...snapshots.readProjectSnapshotView(projectId), projectExists: true, tasks: [] };
  const missing = (): never => { throw new PublicError('not_found', operation, undefined, { details: { reason: 'object_not_found' } }); };
  if (!view.projectExists) missing();
  const fact = key === 'taskId' ? view.tasks.find(item => item.task?.id === id && item.ownership === 'same_project') : undefined;
  const task = key === 'taskId' ? fact?.task ?? missing() : undefined;
  const feature = key === 'featureId' || task ? reads.readFeaturePlanView(task?.featureId ?? id)?.feature : undefined;
  if ((key === 'featureId' || task) && (!feature || feature.projectId !== projectId)) missing();
  const phaseId = key === 'phaseId' ? id : feature?.phaseId ?? undefined;
  const phase = phaseId === undefined ? undefined : reads.readPhaseRecord(phaseId);
  if (phaseId !== undefined && (!phase || phase.projectId !== projectId)) missing();
  const target = { projectId, ...(phaseId === undefined ? {} : { phaseId }),
    ...(feature === undefined ? {} : { featureId: feature.id }), ...(task === undefined ? {} : { taskId: task.id }) };
  const project = view.projectSettings;
  const scope = (kind: 'phase' | 'feature' | 'task', scopeId: string | undefined) => {
    const override = scopeId === undefined ? undefined : project?.payload.objectOverrides?.[kind]?.[scopeId];
    if (override === undefined) return undefined;
    return { scopeId: scopeId!, scopeRevision: project!.revision,
      projectId, ...(kind === 'feature' && phaseId ? { phaseId } : {}),
      ...(kind === 'task' ? { featureId: feature!.id } : {}),
      payload: { schemaVersion: 2, ...override } };
  };
  const input: MergeEffectiveSettingsInput = { target,
    global: view.globalSettings === null ? null : { scopeId: 'global', scopeRevision: view.globalSettings.revision, payload: view.globalSettings.payload },
    project: project === null ? null : { scopeId: projectId, scopeRevision: project.revision, payload: project.payload },
    phase: scope('phase', phaseId), feature: scope('feature', feature?.id), task: scope('task', task?.id) };
  const effective = mergeEffectiveSettings(input);
  if (task && task.configSource !== 'project_default' && task.configSource !== 'global_default') {
    const { schemaVersion: _schema, maxCodeAttempts: _cap, workTimeoutMs: _work, toolTimeoutMs: _tool, harness: _harness, ...route }
      = validateTaskExecutionConfig(task.executionConfig, operation);
    return { ...effective, target, configured: true, explicitTaskStrategy: {
      strategy: validateConfiguredRuntimeStrategy(route, { operation }, 'explicitStrategy'),
      source: { kind: 'project_default', scopeType: 'task', scopeId: task.id, scopeRevision: task.revision, sourceKey: 'explicitStrategy' } } };
  }
  return { ...effective, target };
}
