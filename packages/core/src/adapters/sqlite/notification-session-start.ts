import type Database from 'better-sqlite3';
import { notificationDeliveryCorrupt, NOTIFICATION_PROJECTION_OPERATION } from '../../ports/notification-delivery.js';

/** Internal Session events retain their own schema; do not widen the public event vocabulary. */
export function deriveSessionStartNotification(db: Database.Database, row: {
  project_id: string | null; aggregate_type: string; aggregate_id: string; sequence: number; payload: string;
}): Readonly<Record<string, unknown>> | null {
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(row.payload); }
  catch { throw notificationDeliveryCorrupt(NOTIFICATION_PROJECTION_OPERATION, 'invalid_session_event'); }
  if (!payload || payload.schemaVersion !== 1 || row.aggregate_type !== 'session'
    || !['reserved', 'started', 'ended', 'stopped'].includes(String(payload.status))
    || typeof payload.executionStage !== 'string') {
    throw notificationDeliveryCorrupt(NOTIFICATION_PROJECTION_OPERATION, 'invalid_session_event');
  }
  if (payload.status !== 'started' || row.project_id === null) return null;
  const owner = db.prepare(`SELECT a.id attempt_id,a.task_id,a.run_id,s.runtime FROM sessions s
    JOIN attempts a ON a.id=s.attempt_id AND a.project_id=s.project_id
    WHERE s.id=? AND s.project_id=?`).get(row.aggregate_id, row.project_id) as {
      attempt_id: string; task_id: string; run_id: string; runtime: string;
    } | undefined;
  if (!owner) return null;
  const prior = db.prepare(`SELECT 1 FROM state_events WHERE run_id=? AND sequence<?
    AND event_type='work.session.updated' AND json_extract(payload,'$.status')='started' LIMIT 1`)
    .get(owner.run_id, row.sequence);
  const priorTaskStart = db.prepare(`SELECT 1 FROM state_events e
    JOIN sessions s ON s.id=e.aggregate_id AND s.project_id=?
    JOIN attempts a ON a.id=s.attempt_id AND a.project_id=s.project_id
    WHERE e.run_id=? AND e.sequence<? AND e.aggregate_type='session'
      AND e.event_type='work.session.updated' AND json_extract(e.payload,'$.status')='started'
      AND a.run_id=? AND a.task_id=? LIMIT 1`)
    .get(row.project_id, owner.run_id, row.sequence, owner.run_id, owner.task_id);
  if (priorTaskStart) return null;
  return { schemaVersion: 1, kind: 'task_started', runId: owner.run_id, taskId: owner.task_id,
    attemptId: owner.attempt_id, sessionId: row.aggregate_id, runtime: owner.runtime, runStarted: prior === undefined };
}
