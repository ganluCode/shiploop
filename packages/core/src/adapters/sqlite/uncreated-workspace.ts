import { createHash } from 'node:crypto';
import type { SqliteStorageSession } from './session.js';

/** Positive preflight-stop evidence is required; null timestamps alone prove nothing. */
export function readUncreatedWorkspaceProof(session: SqliteStorageSession, projectId: string, workspaceId: string,
  options: { readonly allowQuarantined?: boolean } = {}): string | null {
  const db = session.database;
  const ws = db.prepare(`SELECT * FROM managed_workspaces WHERE project_id=? AND id=?
    AND (status='retained' OR (?=1 AND status='quarantined')) AND head_commit IS NULL AND code_digest IS NULL`)
    .get(projectId, workspaceId, options.allowQuarantined === true ? 1 : 0) as
    { feature_id: string; run_id: string; attempt_id: string; canonical_path: string } | undefined;
  if (!ws) return null;
  const operations = db.prepare(`SELECT * FROM workspace_operations WHERE project_id=? AND workspace_id=? ORDER BY id`)
    .all(projectId, workspaceId) as { kind: string; status: string; attempt_id: string; result_json: string | null }[];
  if (!operations.length || operations.some(op => op.kind !== 'prepare' || op.status !== 'failed' || op.result_json === null)) return null;
  const attempts = db.prepare(`SELECT a.* FROM attempts a JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
    WHERE a.project_id=? AND a.feature_id=? AND r.purpose<>'plan' ORDER BY a.id`)
    .all(projectId, ws.feature_id) as { id: string; status: string; execution_stage: string; invocation_id: string | null;
      session_id: string | null; started_at: number | null; ended_at: number | null }[];
  if (!attempts.length || attempts.some(a => !['failed', 'cancelled', 'interrupted'].includes(a.status)
    || a.execution_stage !== 'preflight' || a.invocation_id !== null || a.session_id !== null
    || a.started_at !== null || a.ended_at === null)) return null;
  if (db.prepare(`SELECT 1 FROM runtime_start_reservations s JOIN runs r ON r.project_id=s.project_id AND r.id=s.run_id
      WHERE r.project_id=? AND r.feature_id=? AND r.purpose<>'plan' LIMIT 1`).get(projectId, ws.feature_id)
    || db.prepare(`SELECT 1 FROM sessions s JOIN attempts a ON a.id=s.attempt_id JOIN runs r ON r.id=a.run_id
      WHERE a.project_id=? AND a.feature_id=? AND r.purpose<>'plan' LIMIT 1`).get(projectId, ws.feature_id)
    // A completed dependency integration writes its own workspace, before this
    // Feature workspace exists. It is not evidence of a target workspace writer.
    || db.prepare(`SELECT 1 FROM git_operations WHERE project_id=? AND feature_id=?
      AND NOT (operation_type='integration' AND attempt_id IS NULL AND status='succeeded'
        AND settled_at IS NOT NULL AND receipt IS NOT NULL AND worktree_path<>?) LIMIT 1`)
      .get(projectId, ws.feature_id, ws.canonical_path)
    || db.prepare(`SELECT 1 FROM workspace_leases l JOIN attempts a ON a.id=l.owner_id
      WHERE a.project_id=? AND a.feature_id=? LIMIT 1`).get(projectId, ws.feature_id)) return null;
  const notifications = db.prepare(`SELECT n.* FROM attempt_notifications n JOIN attempts a ON a.id=n.attempt_id JOIN runs r ON r.id=a.run_id
    WHERE a.project_id=? AND a.feature_id=? AND r.purpose<>'plan' ORDER BY n.id`).all(projectId, ws.feature_id) as { attempt_id: string; receipt: string }[];
  for (const a of attempts) {
    if (!notifications.some(n => { const receipt = JSON.parse(n.receipt);
      return n.attempt_id === a.id && receipt.disposition === 'applied' && receipt.stopConfirmed === true
        && receipt.runtimeCompleted === false && receipt.resultSaved === true; })) return null;
  }
  const checkpoints = db.prepare(`SELECT principal_id,command_id,result_json FROM command_receipts WHERE project_id=?
    AND principal_id IN ('core-workspace-directory','core-workspace-process','core-workspace-stop')
    AND json_extract(result_json,'$.workspaceId')=? ORDER BY principal_id,command_id`).all(projectId, workspaceId) as
    { principal_id: string; command_id: string; result_json: string }[];
  if (checkpoints.some(c => c.principal_id === 'core-workspace-directory')) return null;
  for (const process of checkpoints.filter(c => c.principal_id === 'core-workspace-process')) {
    const stopped = checkpoints.find(c => c.principal_id === 'core-workspace-stop' && c.command_id === process.command_id);
    if (!stopped || JSON.stringify(JSON.parse(stopped.result_json).value) !== JSON.stringify(JSON.parse(process.result_json).value)) return null;
  }
  return createHash('sha256').update(JSON.stringify({ ws, operations, attempts, notifications, checkpoints })).digest('hex');
}
