import { selectTaskStrategy, validateTaskExecutionConfig } from './task-strategy-selection.js';
import type { ExecutionInputPreparationView } from '../ports/execution-input-prepare.js';
import type { TaskRecord } from '../ports/plan-store.js';

/** Resolve defaults at the Task boundary; explicit Task overrides keep precedence. */
export function resolveTaskRuntimeStrategy(task: Pick<TaskRecord, 'executionConfig' | 'configSource' | 'configSourceKey' | 'complexity'>,
  settings: ExecutionInputPreparationView['settings']) {
  const original = validateTaskExecutionConfig(task.executionConfig, 'TaskRuntimeStrategy.resolve');
  if (task.configSource !== 'project_default' && task.configSource !== 'global_default') {
    return { executionConfig: { ...original }, configSource: task.configSource, configSourceKey: task.configSourceKey };
  }
  const selected = selectTaskStrategy({ global: settings.global, project: settings.project, complexity: task.complexity });
  // Routing changes do not silently raise the Task's authorized execution limits.
  const { maxCodeAttempts: _attempts, workTimeoutMs: _work, toolTimeoutMs: _tool, ...routing } = selected.executionConfig;
  return { ...selected, executionConfig: { ...routing,
    ...(original.maxCodeAttempts === undefined ? {} : { maxCodeAttempts: original.maxCodeAttempts }),
    ...(original.workTimeoutMs === undefined ? {} : { workTimeoutMs: original.workTimeoutMs }),
    ...(original.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: original.toolTimeoutMs }),
  } };
}
