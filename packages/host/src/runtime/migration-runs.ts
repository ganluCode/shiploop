import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectToHost } from '../client/index.js';

interface Run {
  id: string;
  projectId: string;
  revision: number;
  status: string;
  reason: string | null;
}

function query<T>(root: string, sql: string, ...args: string[]): T[] {
  const db = new DatabaseSync(join(root, 'core.sqlite'), { readOnly: true });
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
}

const runs = 'SELECT id,project_id AS projectId,revision,status,reason FROM runs';
export function activeRuns(root: string) {
  return query<Run>(root, runs + " WHERE status IN ('queued','running','pausing','cancelling')");
}

export function assertQuiet(root: string) {
  if (
    activeRuns(root).length ||
    query(
      root,
      `SELECT 1 FROM workspace_leases
      UNION ALL SELECT 1 FROM attempts WHERE status IN ('preparing','executing','verifying')
      UNION ALL SELECT 1 FROM run_dispatch_claims WHERE state IN ('held','quarantined') LIMIT 1`,
    ).length
  ) {
    throw Error('execution_not_settled');
  }
}

export interface PauseIntent {
  id: string;
  commandId: string;
  projectId: string;
}

// The worker may exit between Host commit and saving the returned pause receipt.
export function reconcilePause(root: string, paused: string[], intent?: PauseIntent) {
  if (!intent || paused.includes(intent.id)) return;
  if (
    query(
      root,
      `SELECT 1 FROM command_receipts WHERE project_id=? AND command_id=?
      AND operation='execution.pause' AND status='completed'`,
      intent.projectId,
      intent.commandId,
    ).length
  ) {
    paused.push(intent.id);
  }
}

export async function pauseRuns(root: string, paused: string[], checkpoint: (intent?: PauseIntent) => void) {
  const client = await connectToHost({ canonicalRoot: root });
  try {
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      checkpoint();
      const active = activeRuns(root);
      if (!active.length) return;
      for (const run of active) {
        if (run.status !== 'running' && run.status !== 'queued') continue;
        const commandId = randomUUID();
        checkpoint({ commandId, id: run.id, projectId: run.projectId });
        const receipt = await client.pauseExecution({
          commandId,
          projectId: run.projectId,
          runId: run.id,
          expectedRevision: run.revision,
        });
        if (receipt.status !== 'completed') throw Error('pause_rejected');
        if (!paused.includes(run.id)) paused.push(run.id);
        checkpoint();
      }
      await delay(500);
    }
    throw Error('pause_timeout');
  } finally {
    client.close();
  }
}

// Re-read the current revision. Only resume runs explicitly paused by this migration.
export async function resumeRuns(root: string, paused: string[], save: () => void) {
  if (!paused.length) return;
  const client = await connectToHost({ canonicalRoot: root });
  try {
    for (const id of [...paused]) {
      const [run] = query<Run>(root, runs + ' WHERE id=?', id);
      if (!run || run.status === 'pausing') continue;
      if (run.status === 'paused') {
        if (run.reason !== 'user_pause') continue;
        const receipt = await client.resumeExecution({
          projectId: run.projectId,
          runId: id,
          expectedRevision: run.revision,
        });
        if (receipt.status !== 'completed') continue;
      }
      paused.splice(paused.indexOf(id), 1);
      save();
    }
  } finally {
    client.close();
  }
}
