import { readCurrentWorkspaceWriter, isUnstartedClaimBeforeWorkspacePreparation } from './workspace-writer.js';
import { createSqliteVerificationStore } from './verification-store.js';
import { createSqliteDispatchRecovery, workRecoveryFingerprint } from './dispatch-recovery.js';
import { createSqliteAttemptAccess } from './attempt-store.js';
import { canRecoverFailedVerification, canRecoverFailedRuntime } from './failed-verification-recovery.js';
import { createSqliteExecutionAccess } from './execution-store.js';
import { createSqliteGitOperationStore, GIT_OPERATION_COLUMNS, gitOperationRecordFromRow } from './git-operations.js';
import { messageFromRow, manifestFromRow } from './work-recording-store.js';
import { SESSION_COLUMNS, workSessionRecordFromRow } from './work-session-store.js';
import { mapManagedWorkspaceRow, mapWorkspaceOperationRow } from './workspace.js';
import { transactSqliteConsistentRead } from './state-store.js';
import { WORK_RECORDING_RECOVERY_MAX_MESSAGES, WORK_RECORDING_RECOVERY_MAX_MANIFESTS,
  WORK_RECORDING_RECOVERY_MAX_ARTIFACTS } from '../../application/work-recording-recovery.js';
import type { SqliteStorageSession } from './session.js';
import type { ArtifactRecord } from '../../ports/artifact-store.js';
import { StorageError } from '../../ports/errors.js';
import type { GitOperationRecord } from '../../ports/git-operations.js';
import type { WorkRecoveryReconciliationEvidence, WorkRecoveryReceiptSettlement, WorkRecoveryReconciliationSnapshot,
  WorkRecoveryReconciliationStore, WorkRecoveryRelease } from '../../ports/work-recovery-reconciliation.js';
import type { WorkResourceAccess, WorkResourceSnapshot } from '../../ports/work-resources.js';
import type { WorkStartupRecoveryEvidence } from '../../ports/work-startup-recovery.js';
import type { ManagedWorkspaceRecord, WorkspaceOperationRecord } from '../../ports/workspace.js';

interface ArtifactRow {
  id: string; project_id: string; kind: string; media_type: string; status: string; expected_hash: string;
  content_hash: string | null; size_bytes: number | null; storage_locator: string; version: number;
  failure_reason: string | null; revision: number; created_at: number; updated_at: number;
}

// Match the recording recovery bound: each event may publish both a content
// artifact and attachments, plus progress manifests and event chunks.
const ARTIFACT_LIMIT = WORK_RECORDING_RECOVERY_MAX_ARTIFACTS;
const GIT_OPERATION_LIMIT = 16;
const WORKSPACE_OPERATION_LIMIT = 16;
const RECORDING_MESSAGE_LIMIT = WORK_RECORDING_RECOVERY_MAX_MESSAGES;
const RECORDING_MANIFEST_LIMIT = WORK_RECORDING_RECOVERY_MAX_MANIFESTS;
const RECORDING_ARTIFACT_LIMIT = WORK_RECORDING_RECOVERY_MAX_ARTIFACTS;

function artifactFromRow(row: ArtifactRow, operation = 'WorkRecovery.artifacts'): ArtifactRecord {
  if (!['pending', 'ready', 'failed'].includes(row.status)) {
    throw new StorageError('corrupt', operation, 'Invalid stored artifact status', {
      entity: { type: 'artifact', id: row.id, projectId: row.project_id },
    });
  }
  return {
    id: row.id, projectId: row.project_id, kind: row.kind, mediaType: row.media_type,
    status: row.status as ArtifactRecord['status'], expectedHash: row.expected_hash,
    contentHash: row.content_hash, sizeBytes: row.size_bytes, locator: row.storage_locator,
    version: row.version, failureReason: row.failure_reason, revision: row.revision,
    createdAtUtcMs: row.created_at, updatedAtUtcMs: row.updated_at,
  };
}

function fail(reason: string): never {
  throw new StorageError('conflict', 'WorkRecovery', reason, { details: { reason } });
}

export function createSqliteWorkRecoveryReconciliationStore(session: SqliteStorageSession, options: {
  readonly resources: WorkResourceAccess;
  readonly nowUtcMs?: () => number;
}): WorkRecoveryReconciliationStore {
  const db = session.database;
  const now = options.nowUtcMs ?? Date.now;
  const dispatch = createSqliteDispatchRecovery(session);
  const attempts = createSqliteAttemptAccess(session);

  function loadWorkspace(projectId: string, featureId: string): ManagedWorkspaceRecord | null {
    const row = db.prepare('SELECT * FROM managed_workspaces WHERE project_id = ? AND feature_id = ?')
      .get(projectId, featureId) as Record<string, unknown> | undefined;
    return mapManagedWorkspaceRow(row);
  }

  function loadSession(attemptId: string) {
    const row = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE attempt_id = ?`)
      .get(attemptId) as Parameters<typeof workSessionRecordFromRow>[0] | undefined;
    return row === undefined ? null : workSessionRecordFromRow(row);
  }

  function loadArtifacts(projectId: string, ids: readonly string[]): ArtifactRecord[] {
    const unique = [...new Set(ids)].slice(0, ARTIFACT_LIMIT);
    if (unique.length === 0) return [];
    const rows: ArtifactRow[] = [];
    // Keep each SQL statement below SQLite's parameter limit.
    for (let offset = 0; offset < unique.length; offset += 128) {
      const page = unique.slice(offset, offset + 128);
      rows.push(...db.prepare(`SELECT id, project_id, kind, media_type, status, expected_hash, content_hash,
      size_bytes, storage_locator, version, failure_reason, revision, created_at, updated_at
      FROM artifacts WHERE project_id = ? AND id IN (${page.map(() => '?').join(',')}) ORDER BY id`)
      .all(projectId, ...page) as ArtifactRow[]);
    }
    return rows.map(row => artifactFromRow(row));
  }

  function loadPendingGitOperations(projectId: string, runId: string): GitOperationRecord[] {
    const rows = db.prepare(`SELECT ${GIT_OPERATION_COLUMNS} FROM git_operations
      WHERE project_id = ? AND run_id = ? AND status = 'pending' ORDER BY id LIMIT ${GIT_OPERATION_LIMIT}`)
      .all(projectId, runId) as Parameters<typeof gitOperationRecordFromRow>[0][];
    return rows.map(row => gitOperationRecordFromRow(row));
  }

  function loadPendingWorkspaceOperations(projectId: string, runId: string,
    workspaceId: string | null): WorkspaceOperationRecord[] {
    const rows = db.prepare(`SELECT * FROM workspace_operations WHERE project_id = ? AND status = 'pending'
      AND (run_id = ? ${workspaceId === null ? '' : 'OR workspace_id = ?'}) ORDER BY id LIMIT ${WORKSPACE_OPERATION_LIMIT}`)
      .all(projectId, runId, ...(workspaceId === null ? [] : [workspaceId])) as Record<string, unknown>[];
    return rows.map(row => mapWorkspaceOperationRow(row)!);
  }

  function loadRecording(projectId: string, sessionId: string | null) {
    if (sessionId === null) return { messages: [], manifests: [], artifactIds: [], indexGaps: [], indexLimited: false };
    const indexGaps: string[] = [];
    const messageRows = db.prepare<[string, string], Record<string, string | number | null>>(
      `SELECT * FROM session_messages WHERE project_id = ? AND session_id = ? ORDER BY sequence LIMIT ${RECORDING_MESSAGE_LIMIT + 1}`,
    ).all(projectId, sessionId);
    const manifestRows = db.prepare<[string, string], Record<string, string | number | null>>(
      `SELECT * FROM recording_manifests WHERE project_id = ? AND session_id = ? ORDER BY version LIMIT ${RECORDING_MANIFEST_LIMIT + 1}`,
    ).all(projectId, sessionId);
    const recordingArtifactRows = db.prepare<[string, string, string], { id: string }>(
      `SELECT id FROM artifacts WHERE project_id = ? AND storage_locator >= ? AND storage_locator < ?
        ORDER BY storage_locator, id LIMIT ${RECORDING_ARTIFACT_LIMIT + 1}`,
    ).all(projectId, `sessions/${sessionId}/`, `sessions/${sessionId}0`);
    const messages = [] as ReturnType<typeof messageFromRow>[];
    for (const row of messageRows.slice(0, RECORDING_MESSAGE_LIMIT)) {
      try { messages.push(messageFromRow(row)); } catch { indexGaps.push('recording_message_index_corrupt'); }
    }
    const manifests = [] as ReturnType<typeof manifestFromRow>[];
    for (const row of manifestRows.slice(0, RECORDING_MANIFEST_LIMIT)) {
      try { manifests.push(manifestFromRow(row)); } catch { indexGaps.push('recording_manifest_index_corrupt'); }
    }
    const indexLimited = messageRows.length > RECORDING_MESSAGE_LIMIT
      || manifestRows.length > RECORDING_MANIFEST_LIMIT || recordingArtifactRows.length > RECORDING_ARTIFACT_LIMIT;
    if (indexLimited) indexGaps.push('recording_recovery_scan_limit');
    const artifactIds = [...new Set([...messages.flatMap(message => [message.contentRef.artifactId, ...message.attachments.map(a => a.artifactId)]),
      ...manifests.flatMap(manifest => manifest.manifestRef === null ? [] : [manifest.manifestRef.artifactId])])];
    return {
      messages, manifests, indexGaps: [...new Set(indexGaps)], indexLimited,
      artifactIds: [...new Set([...artifactIds, ...recordingArtifactRows.map(row => row.id)])],
    };
  }

  function assertSourceIdentity(source: WorkStartupRecoveryEvidence, attempt: ReturnType<typeof attempts.getAttempt>): void {
    if (attempt.projectId !== source.projectId || attempt.runId !== source.runId
      || attempt.owner !== source.owner || attempt.hostInstanceId !== source.hostInstanceId
      || attempt.executionVersion !== source.executionVersion) fail('source_identity_changed');
  }

  function dispatchAttempt(attempt: ReturnType<typeof attempts.getAttempt>) {
    return { id: attempt.id, project_id: attempt.projectId, feature_id: attempt.featureId, run_id: attempt.runId,
      owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion };
  }

  function assertFingerprint(attemptId: string, expected: string | undefined) {
    if (expected === undefined || expected !== workRecoveryFingerprint(session, attemptId)) fail('recovery_snapshot_changed');
  }

  function identity(snapshot: { attempt: ReturnType<typeof attempts.getAttempt> }) {
    return { projectId: snapshot.attempt.projectId, attemptId: snapshot.attempt.id,
      owner: snapshot.attempt.owner, hostInstanceId: snapshot.attempt.hostInstanceId,
      executionVersion: snapshot.attempt.executionVersion };
  }

  function assertEvidenceRef(evidenceRef: string, projectId: string): void {
    const artifact = db.prepare<[string], { project_id: string; status: string }>(
      'SELECT project_id, status FROM artifacts WHERE id = ?',
    ).get(evidenceRef);
    if (artifact === undefined || artifact.project_id !== projectId || artifact.status !== 'ready') {
      fail('evidence_reference_invalid');
    }
  }

  function assertEvidenceIdentity(source: WorkStartupRecoveryEvidence,
    attempt: ReturnType<typeof attempts.getAttempt>, evidence: WorkRecoveryReconciliationEvidence,
    expectedStatus: WorkRecoveryReconciliationEvidence['status']): void {
    if (evidence.schemaVersion !== 1 || evidence.kind !== 'work-recovery-reconciliation'
      || evidence.status !== expectedStatus || evidence.projectId !== source.projectId
      || evidence.featureId !== attempt.featureId || evidence.runId !== source.runId
      || evidence.taskId !== attempt.taskId || evidence.attemptId !== attempt.id
      || evidence.owner !== attempt.owner || evidence.hostInstanceId !== attempt.hostInstanceId
      || evidence.executionVersion !== attempt.executionVersion) {
      fail('recovery_evidence_identity_changed');
    }
    const workspace = loadWorkspace(source.projectId, attempt.featureId);
    if (evidence.workspace !== null && (workspace === null || evidence.workspace.id !== workspace.id)) {
      fail('workspace_identity_changed');
    }
  }

  function assertCurrentWorkspaceOwner(workspace: ManagedWorkspaceRecord, attempt: ReturnType<typeof attempts.getAttempt>): void {
    const writer = readCurrentWorkspaceWriter(session, workspace.projectId, workspace.id);
    if (workspace.projectId !== attempt.projectId || workspace.featureId !== attempt.featureId
      || !writer || writer.run_id !== attempt.runId || writer.attempt_id !== attempt.id
      || writer.owner_id !== attempt.owner || writer.host_instance_id !== attempt.hostInstanceId
      || writer.execution_version !== attempt.executionVersion) fail('workspace_identity_changed');
  }

  function updateAttemptDiagnostic(attemptId: string, evidenceRef: string, timestamp: number): void {
    const changed = db.prepare(`UPDATE attempts SET diagnostic_ref = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND status = 'interrupted'`).run(evidenceRef, timestamp, attemptId);
    if (changed.changes !== 1) fail('attempt_not_interrupted');
  }

  function updateWorkspace(workspace: ManagedWorkspaceRecord, attempt: ReturnType<typeof attempts.getAttempt>,
    status: 'retained' | 'quarantined', evidence: WorkRecoveryReconciliationEvidence, timestamp: number): void {
    assertCurrentWorkspaceOwner(workspace, attempt);
    if (workspace.status === 'cleaned') fail('workspace_cleaned');
    const headCommit = evidence.workspace?.headCommit ?? workspace.headCommit;
    const codeDigest = evidence.workspace?.codeDigest ?? workspace.codeDigest;
    if (workspace.status === status && workspace.headCommit === headCommit && workspace.codeDigest === codeDigest) return;
    const changed = db.prepare(`UPDATE managed_workspaces SET status = ?, head_commit = ?, code_digest = ?,
      revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? AND revision = ? AND status <> 'cleaned'
      AND feature_id = ? AND run_id = ? AND attempt_id = ? AND owner_id = ? AND host_instance_id = ? AND execution_version = ?`)
      .run(status, headCommit, codeDigest, timestamp, workspace.projectId, workspace.id, workspace.revision,
        workspace.featureId, workspace.runId, workspace.attemptId, workspace.ownerId, workspace.hostInstanceId, workspace.executionVersion);
    if (changed.changes !== 1) fail('workspace_identity_changed');
  }

  return {
    load(source) {
      return session.database.inTransaction ? load() : transactSqliteConsistentRead(session, 'WorkRecovery.load', load);
      function load(): WorkRecoveryReconciliationSnapshot {
        const attempt = attempts.getAttempt(source.projectId, source.attemptId);
        assertSourceIdentity(source, attempt);
        const run = db.prepare<[string, string], { status: string }>('SELECT status FROM runs WHERE project_id = ? AND id = ?')
          .get(source.projectId, source.runId);
        if (run === undefined) fail('run_missing');
        const workspace = loadWorkspace(source.projectId, attempt.featureId);
        const sessionRecord = loadSession(attempt.id);
        const recording = loadRecording(source.projectId, sessionRecord?.id ?? null);
        const resources: WorkResourceSnapshot = options.resources.readForRecovery({
          projectId: attempt.projectId, attemptId: attempt.id, owner: attempt.owner,
          hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion,
        });
        const recoverySelection = attempt.inputSnapshot.rework?.recovery.selection;
        const recoverySource = recoverySelection !== undefined && recoverySelection.mode !== 'new'
          ? recoverySelection.source : undefined;
        // The immutable Task input snapshot is validated by the execution input path;
        // recovery verifies its own diagnosis, code and Recorder/result Artifacts.
        const refs = [attempt.codeRef, attempt.diagnosticRef,
          sessionRecord?.resultRef ?? null,
          recoverySource?.nativeArchiveRef ?? null,
          ...recording.artifactIds].filter((value): value is string => value !== null);
        const verificationGaps: string[] = [];
        const verification = createSqliteVerificationStore(session);
        const verificationBatches = verification.listAttemptVerificationBatches(source.projectId, attempt.id);
        if (verificationBatches.length > 64) verificationGaps.push('verification_history_limit');
        for (const batch of verificationBatches.slice(0, 64)) {
          if (batch.status === 'running') verificationGaps.push('verification_batch_incomplete');
          if (batch.taskId !== attempt.taskId || batch.runId !== attempt.runId || batch.featureId !== attempt.featureId
            || batch.executionVersion !== attempt.executionVersion
            || batch.policyDigest !== attempt.inputSnapshot.approval?.checkPolicyDigest) verificationGaps.push('verification_identity_mismatch');
          const results = verification.listCheckResults(source.projectId, batch.id);
          if (batch.checkSnapshot.some(check => (check.required || batch.selection.selectedCheckKeys.includes(check.checkKey))
            && !results.some(result => result.checkKey === check.checkKey))) verificationGaps.push('verification_checks_missing');
          for (const check of results) {
            const evidence = verification.readCheckResultEvidence(source.projectId, check.id);
            if (evidence.status !== 'complete') verificationGaps.push('verification_output_incomplete');
            else refs.push(evidence.artifactId);
          }
        }
        const pendingGitOperations = loadPendingGitOperations(source.projectId, source.runId);
        for (const operation of pendingGitOperations) {
          refs.push(...operation.intent.verificationRefs.filter(ref => ref.kind === 'artifact').map(ref => ref.id));
          const batches = operation.intent.verificationRefs.filter(ref => ref.kind === 'verification_batch');
          if (batches.length === 0) verificationGaps.push('git_verification_batch_invalid');
          for (const ref of batches) {
            try {
              const batch = verification.getVerificationBatch(source.projectId, ref.id);
              if (batch.status !== 'passed' || batch.featureId !== operation.intent.featureId
                || batch.runId !== operation.intent.runId || batch.codeDigest !== ref.digest
                || (operation.intent.attemptId !== null && batch.attemptId !== operation.intent.attemptId)
                || batch.executionVersion !== operation.intent.executionVersion) verificationGaps.push('git_verification_batch_invalid');
            } catch { verificationGaps.push('git_verification_batch_invalid'); }
          }
        }
        const pendingWorkspace = workspace === null ? [] : loadPendingWorkspaceOperations(source.projectId, source.runId, workspace.id);
        for (const operation of pendingWorkspace) {
          refs.push(...operation.result?.evidenceRefs ?? []);
          if (operation.result?.errorRef !== null && operation.result?.errorRef !== undefined) refs.push(operation.result.errorRef);
        }
        const failedRuntimeRetryEligible = canRecoverFailedRuntime(session, attempt)
          && pendingGitOperations.length === 0 && pendingWorkspace.length === 0 && verificationBatches.length === 0;
        const failedVerificationRetryEligible = canRecoverFailedVerification(session, attempt)
          && pendingGitOperations.length === 0 && pendingWorkspace.length === 0;
        if (!failedRuntimeRetryEligible && new Set(refs).size > ARTIFACT_LIMIT) verificationGaps.push('verification_artifact_limit');
        const artifacts = loadArtifacts(source.projectId, failedRuntimeRetryEligible
          ? [attempt.diagnosticRef, sessionRecord?.resultRef].filter((ref): ref is string => typeof ref === 'string') : refs);
        const dispatchLink = dispatch.link(dispatchAttempt(attempt));
        const alreadyReconciled = !failedRuntimeRetryEligible && pendingGitOperations.length === 0 && run.status === 'paused' && workspace?.status === 'retained'
          && resources.leases.length === 0 && dispatchLink.gaps.length === 0
          && (dispatchLink.claim === null || dispatchLink.claim.state === 'released');
        const settledTaskCommitOperationIds = (db.prepare(
          `SELECT id FROM git_operations WHERE project_id = ? AND attempt_id = ? AND operation_type = 'task_commit'
           AND status IN ('succeeded', 'no_change') ORDER BY id LIMIT 16`,
        ).all(source.projectId, attempt.id) as { id: string }[]).map(row => row.id);
        return {
          verificationGaps, verificationCodeDigests: verificationBatches.map(batch => batch.codeDigest),
          recoveryFingerprint: workRecoveryFingerprint(session, attempt.id), dispatchGaps: dispatchLink.gaps,
          attempt, runStatus: run.status, failedRuntimeRetryEligible, failedVerificationRetryEligible,
          workspace, session: sessionRecord, recording,
          resources,
          artifacts,
          pendingGitOperations,
          settledTaskCommitOperationIds,
          pendingWorkspaceOperations: pendingWorkspace,
          alreadyReconciled,
          priorEvidenceRef: attempt.diagnosticRef,
        };
      }
    },

    finish(source, evidence, evidenceRef, release: WorkRecoveryRelease, expectedFingerprint,
      settlements?: readonly WorkRecoveryReceiptSettlement[]) {
      session.transactWrite('WorkRecovery.finish', () => {
        assertFingerprint(source.attemptId, expectedFingerprint);
        const attempt = attempts.getAttempt(source.projectId, source.attemptId);
        assertSourceIdentity(source, attempt);
        assertEvidenceRef(evidenceRef, source.projectId);
        assertEvidenceIdentity(source, attempt, evidence, 'reconciled');
        const failedVerification = canRecoverFailedVerification(session, attempt);
        const failedRuntime = canRecoverFailedRuntime(session, attempt);
        if (attempt.status !== 'interrupted' && !failedVerification && !failedRuntime) fail('attempt_not_interrupted');
        const run = db.prepare<[string, string], { status: string; revision: number }>(
          'SELECT status, revision FROM runs WHERE project_id = ? AND id = ?').get(source.projectId, source.runId);
        if (run === undefined) fail('run_missing');
        if (!['interrupted', 'paused'].includes(run!.status)) fail('run_not_recoverable');
        const batch = db.prepare<[string], { status: string }>(
          'SELECT b.status FROM execution_batches b JOIN runs r ON r.batch_id = b.id WHERE r.id = ?').get(source.runId);
        if (!batch || !['queued', 'running', 'pausing', 'paused'].includes(batch.status)) fail('batch_not_recoverable');
        const task = db.prepare<[string], { execution_version: number }>('SELECT execution_version FROM tasks WHERE id = ?').get(attempt.taskId);
        if (task?.execution_version !== attempt.executionVersion + (failedVerification || failedRuntime ? 0 : 1)) fail('stale_recovery_identity');
        if (evidence.status !== 'reconciled' || evidence.gaps.length !== 0) fail('reconciliation_incomplete');
        const workspace = loadWorkspace(source.projectId, attempt.featureId);
        if (workspace === null) fail('workspace_missing');
        const untouched = release.mode === 'unstarted'
          && isUnstartedClaimBeforeWorkspacePreparation(session, source.projectId, workspace.id, attempt.id);
        if (!untouched) assertCurrentWorkspaceOwner(workspace, attempt);
        if (workspace.id !== evidence.workspace?.id) fail('workspace_identity_changed');
        const timestamp = now();
        /* P07-1 / F-008：显式补回执与占用释放/现场保留同一事务：仅接受同
         * Attempt 的 pending task_commit 且 revision CAS 命中；重放同一回执
         * 幂等（settled=false），其它终态/漂移均拒绝，不重放 Git/模型。 */
        if (settlements !== undefined && settlements.length > 0) {
          const gitOperations = createSqliteGitOperationStore(session, { nowUtcMs: now });
          for (const settlement of settlements) {
            const current = gitOperations.getGitOperation(source.projectId, settlement.operationId);
            if (current.intent.operationType !== 'task_commit'
              || current.intent.attemptId !== attempt.id || current.intent.runId !== source.runId
              || current.intent.ownerId !== attempt.owner || current.intent.hostInstanceId !== attempt.hostInstanceId
              || current.revision !== settlement.expectedRevision) fail('settlement_operation_changed');
            const abandoned = settlement.outcome === 'not_executed';
            if (abandoned && (attempt.status !== 'interrupted' || attempt.executionStage !== 'verification'
              || !source.stopConfirmed || evidence.verificationRequiresRecheck !== true
              || settlement.actualCommit !== current.intent.expectedHead
              || evidence.workspace?.headCommit !== settlement.actualCommit
              || !evidence.gitOperations.some(item => item.operationId === settlement.operationId
                && item.outcome === 'not_executed' && item.reasonCode === 'commit_not_observed'))) fail('settlement_operation_changed');
            const settled = gitOperations.finalizeGitOperationInOpenTransaction({
              projectId: source.projectId, operationId: settlement.operationId,
              expectedRevision: settlement.expectedRevision, status: abandoned ? 'failed' : 'succeeded',
              actualCommit: settlement.actualCommit, actualTree: settlement.actualTree,
              exitCode: null, durationMs: null, reasonCode: abandoned ? 'commit_not_observed' : null,
              workspacePreserved: abandoned, deliveryStatus: 'not_requested', settledAtUtcMs: timestamp });
            if (settled.operation.status !== (abandoned ? 'failed' : 'succeeded') || settled.operation.actualCommit === null) {
              fail('settlement_operation_changed');
            }
          }
        }
        if (!failedVerification && !failedRuntime) updateAttemptDiagnostic(attempt.id, evidenceRef, timestamp);
        if (run!.status !== 'paused') {
          const changed = db.prepare(`UPDATE runs SET status = 'paused', reason = ?,
            revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? AND revision = ?`)
            .run(failedVerification ? 'infrastructure_error' : 'restart_recovery', timestamp, source.projectId, source.runId, run!.revision);
          if (changed.changes !== 1) fail('run_changed');
        }
        if (!untouched) updateWorkspace(workspace!, attempt, 'retained', evidence, timestamp);
        if (untouched) {
          const execution = createSqliteExecutionAccess(session, { nowUtcMs: now });
          const reservation = execution.getTaskAttemptReservationInTransaction(attempt.projectId, attempt.taskId, attempt.id);
          if (reservation?.classification === 'code') execution.reclassifyTaskAttemptAsInfrastructureInTransaction({
            projectId: attempt.projectId, taskId: attempt.taskId, attemptKey: attempt.id,
            reason: 'workspace preparation never started; verified during recovery',
          });
        }
        // F-016：恢复核对成功后，遗留 Attempt 已确认停止且无其他活动 Attempt；
        // Task 不能继续停留在 running，否则显式 resume 的 DAG 预演会把历史执行
        // 误判为 resource_busy。这里只回退未通过、无活动占用的 Task，不触碰已
        // passed/failed 记录，也不恢复旧 executionVersion 的写资格。
        db.prepare(`UPDATE tasks SET status = 'pending', revision = revision + 1, updated_at = ?
          WHERE project_id = ? AND id = ? AND status = 'running'
            AND NOT EXISTS (SELECT 1 FROM attempts WHERE attempts.project_id = tasks.project_id
              AND attempts.task_id = tasks.id AND attempts.status IN ('preparing', 'executing', 'verifying'))`)
          .run(timestamp, source.projectId, attempt.taskId);
        const resourceIdentity = identity({ attempt });
        if (release.mode === 'stopped') options.resources.releaseRecoveredStoppedInTransaction(resourceIdentity, release.token);
        else if (release.mode === 'unstarted') options.resources.releaseRecoveredUnstartedInTransaction(resourceIdentity);
        else if (options.resources.readForRecovery(resourceIdentity).leases.length > 0) fail('recovered_occupancy_still_held');
        if (failedRuntime || (failedVerification && attempt.errorKind === 'code_failure'
          && (db.prepare('SELECT status FROM tasks WHERE project_id=? AND id=?').get(source.projectId, attempt.taskId) as { status: string }).status === 'failed')) {
          const changed = db.prepare(`UPDATE tasks SET status='pending',revision=revision+1,updated_at=?
            WHERE project_id=? AND id=? AND status=? AND execution_version=?`)
            .run(timestamp, source.projectId, attempt.taskId,
              attempt.status === 'cancelled' ? 'cancelled' : 'failed', attempt.executionVersion);
          if (changed.changes !== 1) fail('stale_recovery_identity');
        }
        dispatch.releaseForAttempt(dispatchAttempt(attempt), timestamp);
      });
    },

    quarantine(source, evidence, evidenceRef, expectedFingerprint) {
      session.transactWrite('WorkRecovery.quarantine', () => {
        assertFingerprint(source.attemptId, expectedFingerprint);
        const attempt = attempts.getAttempt(source.projectId, source.attemptId);
        assertSourceIdentity(source, attempt);
        assertEvidenceRef(evidenceRef, source.projectId);
        assertEvidenceIdentity(source, attempt, evidence, 'quarantined');
        const task = db.prepare<[string], { execution_version: number }>('SELECT execution_version FROM tasks WHERE id = ?').get(attempt.taskId);
        const failedVerification = canRecoverFailedVerification(session, attempt);
        const failedRuntime = canRecoverFailedRuntime(session, attempt);
        if (task?.execution_version !== attempt.executionVersion + (failedVerification || failedRuntime ? 0 : 1)
          || dispatch.link(dispatchAttempt(attempt)).gaps.includes('dispatch_generation_changed')) fail('stale_recovery_identity');
        if (attempt.status !== 'interrupted' && !failedVerification && !failedRuntime) fail('attempt_not_interrupted');
        const timestamp = now();
        if (!failedVerification && !failedRuntime) updateAttemptDiagnostic(attempt.id, evidenceRef, timestamp);
        const workspace = loadWorkspace(source.projectId, attempt.featureId);
        if (workspace !== null && !isUnstartedClaimBeforeWorkspacePreparation(session, source.projectId, workspace.id, attempt.id)) {
          assertCurrentWorkspaceOwner(workspace, attempt);
          updateWorkspace(workspace, attempt, 'quarantined', evidence, timestamp);
        }
        const resourceIdentity = identity({ attempt });
        const resources = options.resources.readForRecovery(resourceIdentity);
        if (resources.leases.length > 0) options.resources.quarantineRecoveredInTransaction(resourceIdentity);
      });
    },
  };
}
