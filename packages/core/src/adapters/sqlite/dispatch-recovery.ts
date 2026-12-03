import { createHash } from 'node:crypto';
import { StorageError } from '../../ports/errors.js';
import { computeRunDispatchAuthorizationDigest } from '../../ports/execution-dispatch.js';
import type { SqliteStorageSession } from './session.js';
import { createSqliteFeatureResourceAccess } from './feature-resources.js';
import { readCurrentWorkspaceWriter } from './workspace-writer.js';

interface Claim {
  id: string; project_id: string; feature_id: string; run_id: string; claim_version: number;
  owner_id: string; host_instance_id: string; state: string; lease_until: number;
}
interface Slot extends Claim { claim_id: string }
interface Attempt {
  id: string; project_id: string; feature_id: string; run_id: string; owner_id: string;
  host_instance_id: string; execution_version: number;
}
const LIMIT = 128;
const active = "('held', 'quarantined')";
function recoveryConflict(reason: string): never {
  throw new StorageError('conflict', 'WorkRecovery.dispatch', reason, { details: { reason } });
}

/** Adapter-private recovery authority. Call mutations only inside the caller's recovery transaction. */
export function createSqliteDispatchRecovery(session: SqliteStorageSession, options: {
  readonly nowUtcMs?: () => number;
} = {}) {
  const db = session.database;
  const featureResources = createSqliteFeatureResourceAccess(session, options);
  function claims(runId: string): Claim[] {
    const rows = db.prepare<[string], Claim>(`SELECT * FROM run_dispatch_claims WHERE run_id = ? ORDER BY claim_version LIMIT ${LIMIT + 1}`).all(runId);
    if (rows.length > LIMIT) recoveryConflict('dispatch_history_limit');
    return rows;
  }
  function slots(claimId: string): Slot[] {
    const rows = db.prepare<[string], Slot>(`SELECT * FROM execution_slot_claims WHERE claim_id = ? ORDER BY id LIMIT ${LIMIT + 1}`).all(claimId);
    if (rows.length > LIMIT) recoveryConflict('dispatch_history_limit');
    return rows;
  }
  function assertWrite() {
    if (!db.inTransaction) throw new TypeError('Dispatch recovery requires a transaction');
  }
  function quarantine(claim: Claim, reason: string, timestamp: number) {
    assertWrite();
    featureResources.quarantineOwnerInTransaction(claim.project_id, { ownerId: claim.id, ownerVersion: claim.claim_version }, {
      code: reason === 'lease_expired_unverified' ? 'lease_expired_unverified' : 'resource_quarantined',
    });
    // Wall-clock rollback cannot abort fencing or move durable timestamps before acquisition/prior updates.
    db.prepare(`UPDATE execution_slot_claims SET state = 'quarantined', reason = ?, revision = revision + 1,
      updated_at = MAX(?, acquired_at, updated_at) WHERE claim_id = ? AND state = 'held'`).run(reason, timestamp, claim.id);
    db.prepare(`UPDATE run_dispatch_claims SET state = 'quarantined', reason = ?, settled_at = MAX(?, acquired_at, updated_at),
      revision = revision + 1, updated_at = MAX(?, acquired_at, updated_at) WHERE id = ? AND state = 'held'`).run(reason, timestamp, timestamp, claim.id);
  }
  function release(claim: Claim, timestamp: number, reason = 'startup_reconciled') {
    assertWrite();
    // Recovery already has a trusted stop/unstarted proof; release the Feature
    // resource group before the slot and claim in the same transaction.
    featureResources.releaseOwnerAfterStopInTransaction(claim.project_id, { ownerId: claim.id, ownerVersion: claim.claim_version });
    // Expiry does not authorize this path. The caller has proved unstarted or matched stop/reconciliation evidence.
    db.prepare(`UPDATE execution_slot_claims SET state = 'released', reason = ?, released_at = MAX(?, acquired_at, updated_at),
      revision = revision + 1, updated_at = MAX(?, acquired_at, updated_at) WHERE claim_id = ? AND state IN ${active}`)
      .run(reason, timestamp, timestamp, claim.id);
    db.prepare(`UPDATE run_dispatch_claims SET state = 'released', reason = ?, settled_at = MAX(?, acquired_at, updated_at),
      revision = revision + 1, updated_at = MAX(?, acquired_at, updated_at) WHERE id = ? AND state IN ${active}`)
      .run(reason, timestamp, timestamp, claim.id);
  }
  function authorization(runId: string): boolean {
    const run = db.prepare<[string], { project_id: string; feature_id: string; batch_id: string; id: string;
      purpose: string; scope_digest: string; work_key: string; dispatch_ordinal: number }>(
      'SELECT * FROM runs WHERE id = ?').get(runId);
    const intent = db.prepare<[string], { authorization_digest: string; project_id: string; feature_id: string; batch_id: string }>(
      'SELECT * FROM run_dispatch_intents WHERE run_id = ? LIMIT 1').get(runId);
    return run !== undefined && intent !== undefined && intent.project_id === run.project_id
      && intent.feature_id === run.feature_id && intent.batch_id === run.batch_id
      && intent.authorization_digest === computeRunDispatchAuthorizationDigest({ projectId: run.project_id,
        featureId: run.feature_id, batchId: run.batch_id, runId: run.id, purpose: run.purpose,
        scopeDigest: run.scope_digest, workKey: run.work_key, dispatchOrdinal: run.dispatch_ordinal });
  }
  function link(attempt: Attempt): { claim: Claim | null; gaps: string[] } {
    const history = claims(attempt.run_id);
    const receipt = db.prepare<[string], { receipt: string }>('SELECT receipt FROM task_claim_receipts WHERE attempt_id = ?').get(attempt.id);
    let parsed: { dispatch?: { claimId: string; claimVersion: number; slotId: string }; attempt?: {
      id: string; projectId: string; featureId: string; runId: string; owner: string; hostInstanceId: string; executionVersion: number } };
    if (receipt === undefined) return { claim: null, gaps: ['dispatch_receipt_missing'] };
    try {
      parsed = JSON.parse(receipt.receipt);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('Invalid receipt');
    } catch { return { claim: null, gaps: ['dispatch_receipt_corrupt'] }; }
    const receiptMatches = parsed.attempt?.id === attempt.id && parsed.attempt.projectId === attempt.project_id
      && parsed.attempt.featureId === attempt.feature_id && parsed.attempt.runId === attempt.run_id
      && parsed.attempt.owner === attempt.owner_id
      && parsed.attempt.hostInstanceId === attempt.host_instance_id
      && parsed.attempt.executionVersion === attempt.execution_version;
    // Pre-v33 Attempts have no dispatch link, but still require their immutable Core claim receipt.
    if (history.length === 0 && !parsed.dispatch) return { claim: null, gaps: receiptMatches ? [] : ['dispatch_attempt_link_invalid'] };
    const claim = history.find(row => row.id === parsed.dispatch?.claimId) ?? null;
    const slot = claim === null ? undefined : slots(claim.id).find(row => row.id === parsed.dispatch?.slotId);
    const gaps: string[] = [];
    if (!claim || !slot || claim.claim_version !== parsed.dispatch?.claimVersion
      || claim.owner_id !== attempt.owner_id || claim.host_instance_id !== attempt.host_instance_id
      || claim.project_id !== attempt.project_id || claim.feature_id !== attempt.feature_id
      || slot.run_id !== attempt.run_id || slot.project_id !== attempt.project_id
      || slot.feature_id !== attempt.feature_id || slot.claim_version !== claim.claim_version
      || slot.owner_id !== claim.owner_id || slot.host_instance_id !== claim.host_instance_id
      || !receiptMatches) gaps.push('dispatch_attempt_link_invalid');
    if (!authorization(attempt.run_id)) gaps.push('dispatch_authorization_missing_or_changed');
    const current = history.find(row => row.state !== 'released');
    if (current && current.id !== claim?.id) gaps.push('dispatch_generation_changed');
    if (slot?.state === 'released' && claim?.state !== 'released') gaps.push('dispatch_slot_not_retained');
    return { claim, gaps };
  }
  function releaseSettledCodeFailure(attempt: Attempt, timestamp: number): boolean {
    assertWrite();
    const result = link(attempt);
    if (!result.claim || result.claim.state === 'released' || result.gaps.length > 0) return false;
    const stopped = db.prepare(`SELECT w.id FROM attempts a
      JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
      JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
      JOIN sessions s ON s.project_id=a.project_id AND s.attempt_id=a.id
      JOIN managed_workspaces w ON w.project_id=a.project_id AND w.feature_id=a.feature_id
      WHERE a.project_id=? AND a.id=? AND a.status='failed' AND a.ended_at IS NOT NULL
        AND a.error_kind='code_failure' AND a.execution_stage='verification'
        AND r.status='paused' AND r.reason IN ('code_attempts_exhausted','rework_no_progress','work_blocked','work_reported_failed') AND r.pause_requested_at IS NULL
        AND t.status='failed' AND t.execution_version=a.execution_version
        AND s.status='stopped' AND s.stopped_at IS NOT NULL AND s.result_ref=a.diagnostic_ref
        AND s.recording_watermark IS NOT NULL AND (s.recording_gaps IS NULL OR s.recording_gaps='[]')
        AND w.status='ready'
        AND NOT EXISTS (SELECT 1 FROM attempts n WHERE n.project_id=a.project_id AND n.feature_id=a.feature_id
          AND n.id<>a.id AND (n.status IN ('preparing','executing','verifying')
            OR (n.task_id=a.task_id AND n.execution_version>=a.execution_version)))
        AND NOT EXISTS (SELECT 1 FROM workspace_leases l JOIN attempts n ON n.id=l.owner_id
          WHERE n.project_id=a.project_id AND n.feature_id=a.feature_id)
        AND NOT EXISTS (SELECT 1 FROM run_dispatch_claims c
          WHERE c.project_id=a.project_id AND c.feature_id=a.feature_id AND c.id<>? AND c.state IN ${active})
        AND NOT EXISTS (SELECT 1 FROM verification_batches b
          WHERE b.project_id=a.project_id AND b.feature_id=a.feature_id AND b.status='running')
        AND NOT EXISTS (SELECT 1 FROM git_operations g WHERE g.project_id=a.project_id AND g.feature_id=a.feature_id
          AND (g.status IN ('pending','unknown') OR g.delivery_status='pending'))
        AND NOT EXISTS (SELECT 1 FROM workspace_operations o WHERE o.workspace_id=w.id AND o.status='pending')`)
      .get(attempt.project_id, attempt.id, result.claim.id) as { id: string } | undefined;
    if (!stopped) return false;
    const writer = readCurrentWorkspaceWriter(session, attempt.project_id, stopped.id);
    if (!writer || writer.attempt_id !== attempt.id || writer.run_id !== attempt.run_id
      || writer.owner_id !== attempt.owner_id || writer.host_instance_id !== attempt.host_instance_id
      || writer.execution_version !== attempt.execution_version) return false;
    release(result.claim, timestamp, 'settled_code_failure');
    return true;
  }
  return {
    link,
    releaseSettledCodeFailure,
    resumeBlocked(runId: string, timestamp: number): boolean {
      const current = claims(runId).find(row => row.state !== 'released');
      const occupied = db.prepare<[string], Slot>(`SELECT * FROM execution_slot_claims WHERE run_id = ? AND state IN ${active} LIMIT 1`).get(runId);
      if (!current) return occupied !== undefined;
      if (current.state !== 'held' || current.lease_until <= timestamp || !occupied || occupied.state !== 'held'
        || occupied.lease_until <= timestamp || occupied.claim_id !== current.id) return true;
      const latest = db.prepare<[string], Attempt>('SELECT * FROM attempts WHERE run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(runId);
      // Graceful paused holders may continue through the existing stopped-attempt transfer path.
      // An unexplained no-Attempt claim must first pass the trusted startup census.
      return !latest || link(latest).gaps.length > 0;
    },
    /** Census includes claims with no Attempt, slots and legacy orphan resource groups. */
    fence(timestamp: number) {
      assertWrite();
      // Expiry is a fencing event for the complete Feature resource group. It
      // must happen before claim census so an expired resource can never be
      // mistaken for an unstarted claim that is safe to release.
      featureResources.expireInTransaction();
      const rows = db.prepare<[], Claim>(`SELECT * FROM run_dispatch_claims WHERE state IN ${active} ORDER BY id LIMIT ${LIMIT + 1}`).all();
      let blocked = false;
      const attemptIds: string[] = [];
      const gaps = new Map<string, readonly string[]>();
      for (const claim of rows.slice(0, LIMIT)) {
        const attempts = db.prepare<[string], Attempt>(`SELECT * FROM attempts WHERE run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ${LIMIT + 1}`).all(claim.run_id);
        if (attempts.length === 0) {
          // Integration GitAgent writers have their own immutable Attempt and process census.
          const repair = db.prepare(`SELECT a.stopped_at,a.output,a.runtime_request,a.process_identity,p.stopped,json_extract(a.request,'$.source.failureKind') AS failure_kind FROM integration_repair_attempts a
            JOIN integration_execution_claims c ON c.project_id=a.project_id AND c.operation_id=a.operation_id
            LEFT JOIN integration_processes p ON p.project_id=a.project_id AND p.operation_id=a.operation_id
              AND p.process_identity=a.process_identity
            WHERE a.project_id=? AND a.run_id=? AND a.owner_id=? AND a.host_instance_id=?
              AND c.owner_id=a.owner_id AND c.admission='owned'
              AND json_extract(a.request,'$.featureId')=?
              AND json_extract(a.dispatch,'$.claimId')=? AND json_extract(a.dispatch,'$.claimVersion')=?
              AND EXISTS(SELECT 1 FROM execution_slot_claims s WHERE s.id=json_extract(a.dispatch,'$.slotId')
                AND s.project_id=a.project_id AND s.run_id=a.run_id AND s.claim_id=? AND s.claim_version=?
                AND s.owner_id=a.owner_id AND s.host_instance_id=a.host_instance_id AND s.feature_id=?)`)
            .get(claim.project_id,claim.run_id,claim.owner_id,claim.host_instance_id,claim.feature_id,
              claim.id,claim.claim_version,claim.id,claim.claim_version,claim.feature_id) as
              { stopped_at: number | null; output: string | null; runtime_request: string | null; process_identity: string | null;
                stopped: number | null; failure_kind: string } | undefined;
          if (repair) {
            // No launch is legal before binding; retain this admission for the repair consumer.
            if (repair.runtime_request === null && repair.process_identity === null && repair.output === null
              && repair.stopped_at === null && claim.state === 'held') continue;
            const status = repair.output === null ? null : JSON.parse(repair.output).status;
            if (repair.stopped_at !== null && repair.stopped === 1 && (status === 'failed'
              || status === 'no_change' && repair.failure_kind === 'conflict')) release(claim, timestamp, 'integration_repair_stopped');
            else if (repair.stopped_at !== null && repair.stopped === 1 && status === 'modified') continue;
            else blocked = true;
            continue;
          }
          // No Attempt means no trusted launch could have occurred. Reject contradictory durable facts.
          const invalidSlot = slots(claim.id).some(slot => slot.project_id !== claim.project_id
            || slot.run_id !== claim.run_id || slot.feature_id !== claim.feature_id || slot.claim_version !== claim.claim_version
            || slot.owner_id !== claim.owner_id || slot.host_instance_id !== claim.host_instance_id);
          const uncertain = invalidSlot || !authorization(claim.run_id)
            || db.prepare('SELECT id FROM runtime_start_reservations WHERE run_id = ? LIMIT 1').get(claim.run_id)
            || db.prepare('SELECT id FROM managed_workspaces WHERE project_id = ? AND feature_id = ? AND run_id = ? LIMIT 1')
              .get(claim.project_id, claim.feature_id, claim.run_id)
            || db.prepare('SELECT id FROM git_operations WHERE run_id = ? LIMIT 1').get(claim.run_id)
            || db.prepare('SELECT id FROM workspace_operations WHERE run_id = ? LIMIT 1').get(claim.run_id)
            // Workspace leases have no run/feature columns; derive ownership through the
            // immutable Attempt identity so another Feature in the same project cannot
            // quarantine or retain this unstarted claim.
            || db.prepare(`SELECT l.id FROM workspace_leases l
              JOIN attempts a ON a.project_id = l.project_id AND a.id = l.owner_id
              WHERE a.project_id = ? AND a.feature_id = ? AND a.run_id = ? LIMIT 1`)
              .get(claim.project_id, claim.feature_id, claim.run_id);
          const expiredFeatureResource = db.prepare(`SELECT id FROM feature_resource_leases
            WHERE project_id = ? AND owner_id = ? AND owner_version = ?
              AND (state = 'quarantined' OR (state = 'held' AND lease_until <= ?)) LIMIT 1`)
            .get(claim.project_id, claim.id, claim.claim_version, timestamp);
          if (uncertain || expiredFeatureResource) { quarantine(claim, 'dispatch_unstarted_evidence_incomplete', timestamp); blocked = true; }
          else {
            release(claim, timestamp, 'startup_unstarted_verified');
            db.prepare(`UPDATE runs SET status = 'paused', reason = 'restart_recovery', revision = revision + 1,
              updated_at = ? WHERE id = ? AND status IN ('running', 'pausing')`).run(timestamp, claim.run_id);
          }
          continue;
        }
        const related = attempts.filter(attempt => link(attempt).claim?.id === claim.id);
        if (related.length === 0 || attempts.length > LIMIT) {
          quarantine(claim, 'dispatch_attempt_link_invalid', timestamp);
          blocked = true;
          for (const attempt of attempts.slice(0, LIMIT)) {
            attemptIds.push(attempt.id); gaps.set(attempt.id, ['dispatch_attempt_link_invalid']);
          }
          continue;
        }
        // The latest Attempt in this generation owns the recovery decision. Also census any retained older groups.
        const target = related[0]!;
        if (releaseSettledCodeFailure(target, timestamp)) continue;
        const result = link(target);
        const workspace = db.prepare('SELECT id FROM managed_workspaces WHERE project_id=? AND feature_id=?')
          .get(target.project_id, target.feature_id) as { id: string } | undefined;
        const writer = workspace && readCurrentWorkspaceWriter(session, target.project_id, workspace.id);
        const writerMatches = writer && writer.attempt_id === target.id && writer.run_id === target.run_id
          && writer.owner_id === target.owner_id && writer.host_instance_id === target.host_instance_id
          && writer.execution_version === target.execution_version;
        const terminalStopped = writerMatches && result.gaps.length === 0 && db.prepare(`SELECT a.id FROM attempts a
          JOIN sessions s ON s.attempt_id = a.id
          JOIN managed_workspaces w ON w.project_id = a.project_id AND w.feature_id = a.feature_id
          WHERE a.id = ? AND a.status IN ('succeeded', 'failed', 'cancelled')
            AND s.status = 'stopped'
            AND ((s.recording_watermark IS NOT NULL AND (s.recording_gaps IS NULL OR s.recording_gaps = '[]'))
              OR EXISTS (SELECT 1 FROM execution_stop_operations stop JOIN runs r ON r.id=a.run_id
                WHERE stop.project_id=a.project_id AND stop.batch_id=r.batch_id
                  AND stop.status='stopped' AND stop.stop_confirmed=1 AND stop.evidence_ref IS NOT NULL
                  AND ((stop.target_kind='run' AND stop.target_id=a.run_id)
                    OR stop.target_kind='batch'
                    OR (stop.target_kind='feature' AND stop.target_id=a.feature_id))))
            AND (w.status = 'retained' OR (w.status = 'ready' AND a.status = 'succeeded'
              AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.status='passed' AND t.execution_version=a.execution_version)
              AND EXISTS (SELECT 1 FROM attempt_notifications n WHERE n.attempt_id=a.id
                AND json_extract(n.receipt,'$.disposition')='applied'
                AND json_extract(n.receipt,'$.resultSaved')=1 AND json_extract(n.receipt,'$.stopConfirmed')=1)
              AND EXISTS (SELECT 1 FROM git_operations g WHERE g.attempt_id=a.id
                AND g.operation_type='task_commit' AND g.status IN ('succeeded','no_change'))))
            AND NOT EXISTS (SELECT 1 FROM attempts n WHERE n.run_id = a.run_id AND n.status IN ('preparing', 'executing', 'verifying'))
            AND NOT EXISTS (SELECT 1 FROM workspace_leases l JOIN attempts n ON n.id = l.owner_id WHERE n.run_id = a.run_id)
            AND NOT EXISTS (SELECT 1 FROM git_operations g WHERE g.run_id = a.run_id AND g.status = 'pending')
            AND NOT EXISTS (SELECT 1 FROM workspace_operations o WHERE o.run_id = a.run_id AND o.status = 'pending')`).get(target.id);
        if (terminalStopped) {
          // The existing terminal/retention transaction already proved stop. Only settle its stranded consumer;
          // keep Task/Attempt versions, verification results and controlled Git receipts byte-for-byte.
          release(claim, timestamp, 'startup_terminal_stopped');
          db.prepare(`UPDATE runs SET status = 'paused', reason = 'restart_recovery', revision = revision + 1,
            updated_at = ? WHERE id = ? AND status IN ('running', 'pausing')`).run(timestamp, claim.run_id);
          continue;
        }
        quarantine(claim, result.gaps[0] ?? 'startup_recovery_required', timestamp);
        attemptIds.push(target.id);
        gaps.set(target.id, result.gaps);
      }
      const orphanSlot = db.prepare(`SELECT s.id FROM execution_slot_claims s LEFT JOIN run_dispatch_claims c
        ON c.id = s.claim_id WHERE s.state IN ${active} AND (c.id IS NULL OR c.state = 'released') LIMIT 1`).get();
      const orphanLease = db.prepare(`SELECT l.id FROM workspace_leases l LEFT JOIN attempts a ON a.id = l.owner_id
        WHERE a.id IS NULL LIMIT 1`).get();
      return { attemptIds, gaps, blocked: blocked || !!orphanSlot || !!orphanLease, limited: rows.length > LIMIT };
    },
    releaseForAttempt(attempt: Attempt, timestamp: number) {
      assertWrite();
      const result = link(attempt);
      if (result.gaps.length > 0) recoveryConflict(result.gaps[0]!);
      if (result.claim === null) return; // legacy resource groups use the same stop/workspace checks
      if (db.prepare(`SELECT id FROM attempts WHERE run_id = ? AND status IN ('preparing', 'executing', 'verifying') LIMIT 1`).get(attempt.run_id)
        || db.prepare(`SELECT l.id FROM workspace_leases l JOIN attempts a ON a.id = l.owner_id WHERE a.run_id = ? LIMIT 1`).get(attempt.run_id)) {
        recoveryConflict('dispatch_occupancy_unresolved');
      }
      release(result.claim, timestamp);
    },
    releaseForRun(runId: string, timestamp: number, reason = 'planning_cancelled') {
      assertWrite();
      const currentAttempts = db.prepare<[string], { status: string }>(
        'SELECT status FROM attempts WHERE run_id = ? ORDER BY created_at, rowid',
      ).all(runId);
      if (currentAttempts.some(attempt => ['preparing', 'executing', 'verifying'].includes(attempt.status))) {
        recoveryConflict('dispatch_occupancy_unresolved');
      }
      if (db.prepare<[string], { id: string }>(
        'SELECT id FROM workspace_leases WHERE owner_id IN (SELECT id FROM attempts WHERE run_id = ?) LIMIT 1',
      ).get(runId)) recoveryConflict('dispatch_occupancy_unresolved');
      for (const claim of claims(runId)) {
        if (claim.state !== 'released') release(claim, timestamp, reason);
      }
    },
  };
}

/** Compare all recovery-relevant durable facts again after process/Git/Artifact I/O. New Artifacts are not mutable authority. */
export function workRecoveryFingerprint(session: SqliteStorageSession, attemptId: string): string {
  const db = session.database;
  const attempt = db.prepare<[string], Attempt>('SELECT * FROM attempts WHERE id = ?').get(attemptId);
  if (!attempt) return recoveryConflict('attempt_missing');
  const runId = attempt.run_id;
  const queries = [
    ['attempts', 'run_id = ?', runId],
    ['features', 'id = ?', attempt.feature_id],
    ['approvals', 'subject_id = ?', attempt.feature_id],
    ['task_approval_items', 'feature_id = ?', attempt.feature_id],
    ['repository_bindings', 'project_id = ?', attempt.project_id],
    ['project_settings', 'project_id = ?', attempt.project_id],
    ['global_settings', '1 = 1 OR id = ?', attempt.project_id],
    ['tasks', 'feature_id = ?', attempt.feature_id],
    ['runs', 'id = ?', runId],
    ['execution_batches', 'id = (SELECT batch_id FROM runs WHERE id = ?)', runId],
    ['run_dispatch_claims', 'run_id = ?', runId],
    ['execution_slot_claims', 'run_id = ?', runId],
    ['run_dispatch_intents', 'run_id = ?', runId],
    ['managed_workspaces', 'feature_id = ?', attempt.feature_id],
    ['workspace_leases', 'owner_id IN (SELECT id FROM attempts WHERE run_id = ?)', runId],
    ['feature_resource_leases', 'owner_id IN (SELECT id FROM run_dispatch_claims WHERE run_id = ?)', runId],
    ['sessions', 'attempt_id IN (SELECT id FROM attempts WHERE run_id = ?)', runId],
    ['task_claim_receipts', 'attempt_id IN (SELECT id FROM attempts WHERE run_id = ?)', runId],
    ['runtime_start_reservations', 'run_id = ?', runId],
    ['verification_batches', 'run_id = ?', runId],
    ['check_results', 'batch_id IN (SELECT id FROM verification_batches WHERE run_id = ?)', runId],
    ['artifacts', `id IN (SELECT ref FROM (
      SELECT run_id, code_ref AS ref FROM attempts UNION ALL SELECT run_id, diagnostic_ref AS ref FROM attempts
      UNION ALL SELECT run_id, input_ref AS ref FROM attempts
      UNION ALL SELECT a.run_id, s.result_ref AS ref FROM sessions s JOIN attempts a ON a.id = s.attempt_id
      UNION ALL SELECT b.run_id, c.output_artifact_id AS ref FROM check_results c JOIN verification_batches b ON b.id = c.batch_id
      UNION ALL SELECT g.run_id, json_extract(j.value, '$.id') AS ref FROM git_operations g, json_each(g.verification_refs) j
        WHERE json_extract(j.value, '$.kind') = 'artifact'
      ) WHERE run_id = ?)`, runId],
    ['git_operations', 'run_id = ?', runId],
    ['workspace_operations', 'workspace_id IN (SELECT id FROM managed_workspaces WHERE feature_id = ?)', attempt.feature_id],
    ['workspace_operations', 'run_id = ?', runId],
  ];
  const facts = queries.map(([table, where, id]) => {
    const rows = db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY id LIMIT ${LIMIT + 1}`).all(id!);
    if (rows.length > LIMIT) recoveryConflict('recovery_history_limit');
    return [table, rows];
  });
  const verifierProcesses = db.prepare(`SELECT p.* FROM verification_processes p JOIN verification_batches b ON b.id = p.batch_id
    WHERE b.run_id = ? ORDER BY p.batch_id, p.check_key LIMIT ${LIMIT + 1}`).all(runId);
  if (verifierProcesses.length > LIMIT) recoveryConflict('recovery_history_limit');
  facts.push(['verification_processes', verifierProcesses]);
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}
