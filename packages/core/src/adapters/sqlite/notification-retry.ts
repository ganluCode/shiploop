import type Database from 'better-sqlite3';
import { DEFAULT_TASK_MAX_CODE_ATTEMPTS } from '../../ports/execution-budget.js';

const AUTOMATIC_RETRY_REASONS = new Set([
  'code_failure', 'verification_failed', 'runtime_error', 'transient_error',
  'connection_error', 'rate_limited', 'retry_scheduled',
]);

export type NotificationLifecycleClass = 'automatic_retry' | 'manual_action' | 'terminal_failure' | 'progress';

/** Shared classification for Hook/Feishu consumers; keeps automatic retry noise
 * separate from a real terminal failure without inspecting model output. */
export function classifyNotificationLifecycle(summary: Readonly<Record<string, unknown>>,
  facts: { readonly runStatus?: string | null; readonly runReason?: string | null; readonly retryAvailable?: boolean } = {}): NotificationLifecycleClass {
  if (facts.retryAvailable === true || AUTOMATIC_RETRY_REASONS.has(String(facts.runReason ?? ''))
    && ['queued', 'running', 'paused'].includes(String(facts.runStatus ?? ''))) return 'automatic_retry';
  if (summary.kind === 'task_action_required' || facts.runReason === 'manual_pause' || facts.runReason === 'approval_required') return 'manual_action';
  if (summary.kind === 'run_ended' || summary.kind === 'feature_finalization_blocked' || summary.status === 'failed') return 'terminal_failure';
  return 'progress';
}

/** Quota alone is insufficient: a real pause must remain visible. */
export function suppressAutomaticRetryFailure(db: Database.Database, projectId: string | null,
  summary: Readonly<Record<string, unknown>>): boolean {
  if (projectId === null) return false;
  if (summary.kind === 'run_paused') {
    const run = db.prepare(`SELECT r.status,r.reason,a.id AS attempt_id,a.task_id,a.error_kind,
        t.code_attempts_used,t.execution_config
      FROM runs r LEFT JOIN attempts a ON a.project_id=r.project_id AND a.run_id=r.id
        AND a.id=COALESCE(?, a.id)
      LEFT JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
      WHERE r.project_id=? AND r.id=?`).get(summary.attemptId ?? null, projectId, summary.runId) as {
        status: string; reason: string | null; attempt_id: string | null; task_id: string | null;
        error_kind: string | null; code_attempts_used: number | null; execution_config: string | null;
      } | undefined;
    if (!run || run.status !== 'paused' || !AUTOMATIC_RETRY_REASONS.has(run.reason ?? '')
      || run.error_kind !== 'code_failure' || run.code_attempts_used === null || run.execution_config === null) return false;
    const leases = db.prepare(`SELECT 1 FROM workspace_leases l
      JOIN attempts a ON a.id=l.owner_id AND a.project_id=l.project_id
      WHERE a.project_id=? AND a.run_id=? AND l.state IN ('held','quarantined') LIMIT 1`).get(projectId, summary.runId);
    if (leases) return false;
    const cap = JSON.parse(run.execution_config).maxCodeAttempts ?? DEFAULT_TASK_MAX_CODE_ATTEMPTS;
    return Number.isSafeInteger(cap) && run.code_attempts_used < cap
      && classifyNotificationLifecycle(summary, { runStatus: run.status, runReason: run.reason, retryAvailable: true }) === 'automatic_retry';
  }
  if (summary.kind !== 'task_terminal' || summary.status !== 'failed') return false;
  const row = db.prepare(`SELECT a.error_kind,r.status,t.code_attempts_used,t.execution_config
    FROM attempts a JOIN tasks t ON t.id=a.task_id AND t.project_id=a.project_id
    JOIN runs r ON r.id=a.run_id AND r.project_id=a.project_id
    WHERE a.project_id=? AND a.id=? AND a.task_id=? AND a.run_id=?`)
    .get(projectId, summary.attemptId, summary.taskId, summary.runId) as {
      error_kind: string | null; status: string; code_attempts_used: number; execution_config: string;
    } | undefined;
  if (!row || row.error_kind !== 'code_failure' || !['running', 'queued'].includes(row.status)) return false;
  const cap = JSON.parse(row.execution_config).maxCodeAttempts ?? DEFAULT_TASK_MAX_CODE_ATTEMPTS;
  return Number.isSafeInteger(cap) && row.code_attempts_used < cap
    && classifyNotificationLifecycle(summary, { runStatus: row.status, runReason: 'code_failure', retryAvailable: true }) === 'automatic_retry';
}
