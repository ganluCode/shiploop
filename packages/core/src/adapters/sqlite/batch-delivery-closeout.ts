import type { Database } from 'better-sqlite3';

/** Terminal coding Runs do not prove that Batch delivery/repair writers have stopped. */
export function countUnconfirmedBatchDeliveryWriters(db: Database, projectId: string, phaseId?: string): number {
  const processes=db.prepare(`SELECT count(*) AS n FROM batch_delivery_processes p JOIN git_operations g
    ON g.project_id=p.project_id AND g.id=p.operation_id JOIN features f ON f.project_id=g.project_id AND f.id=g.feature_id
    WHERE p.project_id=? AND p.stopped=0 ${phaseId===undefined?'':'AND f.phase_id=?'}`)
    .get(...(phaseId===undefined?[projectId]:[projectId,phaseId])) as {n:number};
  const repairs=db.prepare(`SELECT count(*) AS n FROM batch_repair_events e JOIN batch_delivery_repair_authorizations a
    ON a.project_id=e.project_id AND a.authorization_id=e.authorization_id
    WHERE e.project_id=? AND e.event_key='claim' ${phaseId===undefined?'':"AND json_extract(a.material,'$.payload.phaseId')=?"}
    AND NOT EXISTS(SELECT 1 FROM batch_repair_events s WHERE s.project_id=e.project_id AND s.authorization_id=e.authorization_id AND s.event_key='runtime-stopped')`)
    .get(...(phaseId===undefined?[projectId]:[projectId,phaseId])) as {n:number};
  return processes.n+repairs.n;
}

export function countHeldBatchDeliveryLeases(db: Database, projectId: string, phaseId: string): number {
  return (db.prepare(`SELECT count(DISTINCT l.id) AS n FROM feature_resource_leases l JOIN phase_delivery_candidates c
    ON c.project_id=l.project_id AND l.owner_id='batch-delivery-'||c.id
    WHERE l.project_id=? AND c.phase_id=? AND l.state IN ('held','quarantined')`).get(projectId,phaseId) as {n:number}).n;
}
