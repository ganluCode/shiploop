import type { RunRecord } from '../ports/execution-store.js';
type AuthorizationRun = Pick<RunRecord, 'id' | 'projectId' | 'batchId' | 'featureId' | 'workKey' | 'inputSnapshot'>;

/** Finalization retries retain the original coding authorization, not their repaired workspace HEAD. */
export function resolveBatchTargetBaseline(runs: readonly AuthorizationRun[], readRun: (id: string) => AuthorizationRun): string | null {
  const baselines = runs.map(current => {
    let run = current;
    const seen = new Set<string>();
    while (run.inputSnapshot.finalization !== undefined) {
      if (seen.size >= 8 || seen.has(run.id)) return null;
      seen.add(run.id);
      const scope = run.inputSnapshot.finalization as { historicalRunId?: unknown } | null;
      if (!scope || typeof scope.historicalRunId !== 'string') return null;
      const parent = readRun(scope.historicalRunId);
      if (parent.projectId !== current.projectId || parent.batchId !== current.batchId
        || parent.featureId !== current.featureId || parent.workKey !== current.workKey
        || parent.inputSnapshot.planDigest !== current.inputSnapshot.planDigest) return null;
      run = parent;
    }
    const value = (run.inputSnapshot.integrationAuthorization as { targetBaseline?: unknown } | undefined)?.targetBaseline
      ?? (run.inputSnapshot.workspaceBaseline as { baseCommit?: unknown } | undefined)?.baseCommit;
    return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : null;
  });
  return baselines.length && baselines[0] && baselines.every(value => value === baselines[0]) ? baselines[0] : null;
}
