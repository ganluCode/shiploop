import type Database from 'better-sqlite3';
import { DEFAULT_TASK_MAX_CODE_ATTEMPTS } from '../../ports/execution-budget.js';

/** Quota alone is insufficient: a real pause must remain visible. */
export function suppressAutomaticRetryFailure(db: Database.Database, projectId: string | null,
  summary: Readonly<Record<string, unknown>>): boolean {
  if (projectId === null || summary.kind !== 'task_terminal' || summary.status !== 'failed') return false;
  const row = db.prepare(`SELECT a.error_kind,r.status,t.code_attempts_used,t.execution_config
    FROM attempts a JOIN tasks t ON t.id=a.task_id AND t.project_id=a.project_id
    JOIN runs r ON r.id=a.run_id AND r.project_id=a.project_id
    WHERE a.project_id=? AND a.id=? AND a.task_id=? AND a.run_id=?`)
    .get(projectId, summary.attemptId, summary.taskId, summary.runId) as {
      error_kind: string | null; status: string; code_attempts_used: number; execution_config: string;
    } | undefined;
  if (!row || row.error_kind !== 'code_failure' || !['running', 'queued'].includes(row.status)) return false;
  const cap = JSON.parse(row.execution_config).maxCodeAttempts ?? DEFAULT_TASK_MAX_CODE_ATTEMPTS;
  return Number.isSafeInteger(cap) && row.code_attempts_used < cap;
}
