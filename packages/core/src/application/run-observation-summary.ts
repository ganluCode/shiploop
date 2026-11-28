import type { RunObservationSummary } from '../ports/execution-debug.js';
import { compareRunObservationSources, projectRunObservation } from './run-observation.js';
import type { RunObservationEvent } from '../ports/run-observation.js';

/** Read-only, diagnostic input. Status and attempt identity come from business storage. */
export interface RunObservationSnapshot {
  readonly status: string;
  readonly projectId?: string; readonly featureId?: string; readonly gaps?: readonly string[];
  readonly tasks: readonly { readonly taskId: string; readonly status: string; readonly attemptId?: string; readonly dependsOn: readonly string[] }[];
}
export type DiagnosticRunState = 'running' | 'completed' | 'paused' | 'failed' | 'waiting_human' | 'unknown';

function state(status: string | undefined): DiagnosticRunState {
  switch (status) {
    case 'running': return 'running';
    case 'completed': case 'succeeded': return 'completed';
    case 'paused': return 'paused';
    case 'failed': return 'failed';
    case 'waiting_manual': case 'waiting_human': case 'awaiting_approval': return 'waiting_human';
    default: return 'unknown';
  }
}

/** Never imposes a total order on independent source streams. */
function maximal(nodes: readonly RunObservationEvent[]): RunObservationEvent[] {
  return nodes.filter(a => !nodes.some(b => a !== b && compareRunObservationSources(a.source, b.source) === -1));
}

export function summarizeRunObservations(runId: string, inputs: readonly RunObservationEvent[], snapshot: RunObservationSnapshot | undefined,
  reportedGaps: readonly string[]): RunObservationSummary {
  const byId = new Map<string, RunObservationEvent>();
  const conflicts = new Set<string>();
  const gaps = new Set([...reportedGaps, ...(snapshot?.gaps ?? [])]);
  for (const input of inputs) {
    const projected = projectRunObservation(input);
    if (!projected.ok || projected.event.runId !== runId) { gaps.add('invalid_or_unrelated_observation'); continue; }
    if (conflicts.has(projected.event.eventId)) continue;
    const prior = byId.get(projected.event.eventId);
    if (prior && JSON.stringify(prior) !== JSON.stringify(projected.event)) {
      gaps.add('conflicting_observation'); byId.delete(projected.event.eventId); conflicts.add(projected.event.eventId); continue;
    }
    byId.set(projected.event.eventId, projected.event);
  }
  const nodes = [...byId.values()].sort((a, b) => a.eventId.localeCompare(b.eventId));
  const businessState = state(snapshot?.status);
  if (!snapshot) gaps.add('business_snapshot_unavailable');
  if (!nodes.length) gaps.add('observations_missing');
  const terminal = nodes.filter(n => n.node === 'run.finished');
  if (businessState === 'completed' && !terminal.some(n => n.status === 'succeeded')) gaps.add('terminal_observation_missing');
  if (terminal.some(n => n.status === 'succeeded') && businessState !== 'completed'
    || terminal.some(n => n.status === 'failed' || n.status === 'cancelled') && !['failed', 'unknown'].includes(businessState)) gaps.add('business_log_disagreement');
  const branches = (snapshot?.tasks ?? []).slice().sort((a, b) => a.taskId.localeCompare(b.taskId)).map(task => {
    const own = nodes.filter(n => n.taskId === task.taskId && (task.attemptId ? n.attemptId === task.attemptId : !n.attemptId));
    const lastSucceeded = maximal(own.filter(n => n.status === 'succeeded')).map(n => n.node).sort();
    const active = maximal(own.filter(n => ['running', 'retrying', 'waiting_manual', 'failed', 'pending_reconciliation'].includes(n.status)))
      .filter(n => !own.some(later => compareRunObservationSources(n.source, later.source) === -1))
      .map(n => n.node).sort();
    if (['passed', 'failed', 'cancelled', 'skipped'].includes(task.status) && active.length) gaps.add('task_observation_disagreement');
    return { taskId: task.taskId, status: task.status, ...(task.attemptId ? { attemptId: task.attemptId } : {}),
      dependsOn: [...task.dependsOn].sort(), lastSucceeded, active };
  });
  const lastSucceeded = maximal(nodes.filter(n => !n.taskId && n.status === 'succeeded')).map(n => n.node).sort();
  const active = maximal(nodes.filter(n => !n.taskId && ['running', 'retrying', 'waiting_manual', 'failed', 'pending_reconciliation'].includes(n.status)))
    .filter(n => !nodes.some(later => !later.taskId && compareRunObservationSources(n.source, later.source) === -1)).map(n => n.node).sort();
  const nextActions = businessState === 'running' ? ['wait'] : businessState === 'paused' ? ['reconcile']
    : businessState === 'failed' ? ['inspect_failure'] : businessState === 'waiting_human' ? ['review_approval']
      : businessState === 'completed' ? ['none'] : ['reconcile'];
  return { kind: 'diagnostic_interpretation' as const, runId, state: businessState, source: snapshot ? 'business_snapshot' as const : 'unknown' as const,
    completeness: 'partial' as const, gaps: [...gaps].sort(), lastSucceeded, active, nextActions, nodes, branches };
}
