import { StorageError } from '../../ports/errors.js';
import type { SqliteStorageSession } from './session.js';

/** The workspace keeps its original preparation identity; ordered operation events identify later writers. */
export function readCurrentWorkspaceWriter(session: SqliteStorageSession, projectId: string, workspaceId: string) {
  const db = session.database;
  const workspace = db.prepare(`SELECT project_id, feature_id, run_id, attempt_id, owner_id,
    host_instance_id, execution_version FROM managed_workspaces WHERE project_id = ? AND id = ?`)
    .get(projectId, workspaceId) as WriterRow | undefined;
  if (!workspace) return null;
  const event = db.prepare(`SELECT operation_id FROM state_events WHERE project_id = ?
    AND aggregate_id = ? AND event_type = 'workspace.operation_updated' ORDER BY sequence DESC LIMIT 1`)
    .get(projectId, workspace.feature_id) as { operation_id: string } | undefined;
  // Legacy workspaces without an operation journal retain their original writer.
  if (!event) return workspace;
  const operation = db.prepare(`SELECT project_id, feature_id, run_id, attempt_id, owner_id,
    host_instance_id, execution_version FROM workspace_operations WHERE project_id = ? AND workspace_id = ? AND id = ?`)
    .get(projectId, workspaceId, event.operation_id) as WriterRow | undefined;
  if (!operation || operation.feature_id !== workspace.feature_id) {
    throw new StorageError('corrupt', 'WorkRecovery.workspaceWriter', 'workspace writer journal is incomplete');
  }
  return operation;
}

interface WriterRow {
  project_id: string;
  feature_id: string;
  run_id: string;
  attempt_id: string;
  owner_id: string;
  host_instance_id: string;
  execution_version: number;
}

/** A preflight claim without a workspace intent has not replaced a stopped prior writer. */
export function isUnstartedClaimBeforeWorkspacePreparation(session: SqliteStorageSession,
  projectId: string, workspaceId: string, attemptId: string): boolean {
  const db = session.database;
  const candidate = db.prepare(`SELECT a.id FROM attempts a JOIN managed_workspaces w
    ON w.project_id=a.project_id AND w.feature_id=a.feature_id WHERE a.project_id=? AND a.id=? AND w.id=?
    AND a.execution_stage='preflight' AND a.started_at IS NULL AND a.invocation_id IS NULL AND a.session_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM sessions WHERE attempt_id=a.id)
    AND NOT EXISTS(SELECT 1 FROM workspace_operations WHERE project_id=a.project_id AND attempt_id=a.id)
    AND NOT EXISTS(SELECT 1 FROM git_operations WHERE project_id=a.project_id AND attempt_id=a.id)
    AND NOT EXISTS(SELECT 1 FROM workspace_leases WHERE owner_id=a.id AND process_identity IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM workspace_operations WHERE workspace_id=w.id AND status='pending')`)
    .get(projectId, attemptId, workspaceId);
  if (!candidate) return false;
  const writer = readCurrentWorkspaceWriter(session, projectId, workspaceId);
  if (!writer || writer.attempt_id === attemptId) return false;
  return db.prepare(`SELECT id FROM attempts a WHERE project_id=? AND id=? AND ended_at IS NOT NULL
    AND status IN ('failed','cancelled','interrupted','succeeded')
    AND NOT EXISTS(SELECT 1 FROM workspace_leases WHERE owner_id=a.id)
    AND NOT EXISTS(SELECT 1 FROM sessions WHERE attempt_id=a.id AND status<>'stopped')
    AND NOT EXISTS(SELECT 1 FROM git_operations WHERE attempt_id=a.id AND status IN ('pending','unknown'))`)
    .get(projectId, writer.attempt_id) !== undefined;
}
