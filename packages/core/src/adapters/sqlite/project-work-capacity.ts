import { mergeEffectiveSettings } from '../../application/effective-settings.js';
import { resolveApprovedBatchConcurrency } from '../../ports/feature-dispatch.js';
import { createSqliteStateAccess } from './state-store.js';
import type { SqliteStorageSession } from './session.js';

/** Read inside the claim transaction: Planner and coding share the current project ceiling. */
export function readProjectWorkCapacity(session: SqliteStorageSession, projectId: string, batchSnapshot: unknown): number {
  const state = createSqliteStateAccess(session);
  const global = state.getGlobalSettingsOrNull();
  const project = state.getProjectSettingsOrNull(projectId);
  const settings = mergeEffectiveSettings({
    ...(global ? { global: { scopeRevision: global.revision, payload: global.payload } } : {}),
    ...(project ? { project: { scopeRevision: project.revision, payload: project.payload } } : {}),
  });
  return settings.policies.executionLimits?.value.maxConcurrentWorks ?? resolveApprovedBatchConcurrency(batchSnapshot);
}
