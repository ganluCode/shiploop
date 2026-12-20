import { createHash, randomUUID } from 'node:crypto';
import { StorageError } from '../ports/errors.js';
import { PublicError } from '../ports/commands.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import { createSqliteDispatchRecovery, workRecoveryFingerprint } from './sqlite/dispatch-recovery.js';
import type { WorkRecoveryReconciler } from '../application/work-recovery-reconciliation.js';
import type { WorkRecoveryReconciliationStore } from '../ports/work-recovery-reconciliation.js';
import type { WorkStartupRecoveryEvidence } from '../ports/work-startup-recovery.js';
import type { ArtifactVerifier } from '../application/artifact-verify.js';
import { inspectWorkRecordingRecovery } from '../application/work-recording-recovery.js';
import type { PathService } from '../ports/path-service.js';
import type { RepositoryInspector } from '../ports/repository-inspector.js';
import type { RepositoryBindingRecord } from '../ports/state-store.js';
import type { PlanningCodeBaseline } from '../ports/planning-input-prepare.js';
import type { WorkResourceAccess, WorkResourceStopVerifier } from '../ports/work-resources.js';
import { assertNoPiWriters } from './planning-pre-release-recovery.js';
import { debugEvent } from '../application/execution-debug.js';

/** Failed Planner snapshots are detached worktrees, never managed coding workspaces. */
export function createPlanningStoppedRecovery(options: {
  session: SqliteStorageSession;
  fallback: WorkRecoveryReconciler;
  snapshots: WorkRecoveryReconciliationStore;
  artifacts: ArtifactVerifier;
  paths: PathService;
  inspector: RepositoryInspector;
  inspectorForBinding?: (binding: RepositoryBindingRecord) => RepositoryInspector;
  resources: WorkResourceAccess;
  stopVerifier: WorkResourceStopVerifier;
  binding(projectId: string): Promise<RepositoryBindingRecord>;
  publish(projectId: string, evidence: Readonly<Record<string, unknown>>): Promise<string>;
  nowUtcMs?: () => number;
}) {
  const db = options.session.database;
  const now = options.nowUtcMs ?? Date.now;
  const fail = (reason: string): never => { throw new StorageError('conflict', 'PlanningRecovery.stopped', reason, { details: { reason } }); };
  async function confirmNoWriters() {
    // Read-only repository probes may be finishing their supervisor exit.
    // Wait briefly for confirmed absence; a persistent writer still blocks recovery.
    for (let retry = 0; ; retry++) {
      try { await assertNoPiWriters(); return; }
      catch (error) {
        if (!(error instanceof PublicError) || error.details?.reason !== 'planning_retirement_process_unconfirmed') throw error;
        if (retry === 20) fail('planning_unreleased_process_unconfirmed');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }
  async function inspectSnapshot(projectId: string, featureId: string, baseline: PlanningCodeBaseline) {
    const binding = await options.binding(projectId);
    if (binding.id !== baseline.repositoryBindingId || binding.bindingRevision !== baseline.repositoryBindingRevision
      || binding.repoIdentity !== baseline.repoIdentity) fail('planning_binding_changed');
    const path = await options.paths.locateProjectResource({ projectId }, { type: 'planning_workspace_directory', featureId });
    const inspected = await (options.inspectorForBinding?.(binding) ?? options.inspector).inspect(path.absolutePath);
    if (inspected.canonicalPath !== path.absolutePath || inspected.repoIdentity !== binding.repoIdentity
      || inspected.gitCommonDir !== binding.gitCommonDir || inspected.headCommit !== baseline.headCommit
      || inspected.hasUncommittedChanges) fail('planning_snapshot_changed');
    return { canonicalPath: inspected.canonicalPath, headCommit: inspected.headCommit, repoIdentity: inspected.repoIdentity };
  }
  async function verifyWorkspace(projectId: string, runId: string) {
    const row = db.prepare('SELECT a.feature_id,a.input_snapshot FROM attempts a JOIN runs r ON r.id=a.run_id WHERE a.project_id=? AND a.run_id=? AND r.purpose=\'plan\' ORDER BY a.number DESC LIMIT 1')
      .get(projectId, runId) as { feature_id: string; input_snapshot: string } | undefined;
    if (!row) fail('planning_attempt_missing');
    const input = JSON.parse(row!.input_snapshot);
    if (input.purpose !== 'planning' || !input.codeBaseline) fail('planning_baseline_missing');
    await inspectSnapshot(projectId, row!.feature_id, input.codeBaseline);
  }
  function seal(attemptId: string, runId: string, sessionId: string) {
    const rows = ['planning_contexts', 'session_messages', 'recording_manifests'].map(table => {
      const where = table === 'planning_contexts' ? 'run_id' : 'session_id';
      const values = db.prepare(`SELECT * FROM ${table} WHERE ${where}=? ORDER BY id LIMIT 257`).all(table === 'planning_contexts' ? runId : sessionId);
      if (values.length > 256) fail('planning_recovery_scan_limit');
      return values;
    });
    return createHash('sha256').update(JSON.stringify([workRecoveryFingerprint(options.session, attemptId), rows])).digest('hex');
  }
  async function recover(source: WorkStartupRecoveryEvidence, explicit: boolean) {
    const planner = db.prepare("SELECT id FROM attempts WHERE id=? AND json_extract(input_snapshot,'$.purpose')='planning'").get(source.attemptId);
    const legacyWorkspace = db.prepare('SELECT w.id FROM managed_workspaces w JOIN attempts a ON a.project_id=w.project_id AND a.feature_id=w.feature_id WHERE a.id=?')
      .get(source.attemptId);
    if (!planner || legacyWorkspace) return explicit ? options.fallback.resolve(source) : options.fallback.reconcile(source);
    const snapshot = options.snapshots.load(source);
    const attempt = snapshot.attempt;
    const input = attempt.inputSnapshot as unknown as { purpose?: string; codeBaseline?: PlanningCodeBaseline };
    if (input.purpose !== 'planning' || !input.codeBaseline || snapshot.workspace !== null) {
      return explicit ? options.fallback.resolve(source) : options.fallback.reconcile(source);
    }
    try {
      const session = snapshot.session;
      const run = db.prepare('SELECT status,reason FROM runs WHERE project_id=? AND id=?')
        .get(source.projectId, source.runId) as { status: string; reason: string | null } | undefined;
      debugEvent('planning.recording-failure-recovery.gate', {
        runStatus: run?.status ?? null, runReason: run?.reason ?? null,
        attemptStatus: attempt.status, executionStage: attempt.executionStage,
        sessionStatus: session?.status ?? null, hasResultRef: session?.resultRef !== null && session?.resultRef !== undefined,
        leaseCount: snapshot.resources.leases.length,
        leaseStates: snapshot.resources.leases.map(lease => lease.state),
        leaseProcessIdentityCount: snapshot.resources.leases.filter(lease => lease.processIdentity !== null).length,
        processIdentity: snapshot.resources.processIdentity !== null,
        sourceStopConfirmed: source.stopConfirmed,
        verificationProcessCount: source.verificationProcesses?.length ?? 0,
        pendingGit: snapshot.pendingGitOperations.length,
        pendingWorkspace: snapshot.pendingWorkspaceOperations.length,
      });
      const recordingFailedRecovery = run?.status === 'paused'
        && run.reason === 'recording_failed'
        && attempt.status === 'interrupted'
        && ['runtime', 'verification'].includes(attempt.executionStage)
        && (session?.status === 'ended' || session?.status === 'stopped')
        && session.resultRef !== null
        && snapshot.resources.leases.length === 3
        && snapshot.resources.leases.every(lease => lease.state === 'quarantined')
        && snapshot.resources.processIdentity !== null
        && snapshot.resources.leases.every(lease => lease.processIdentity !== null)
        && source.stopConfirmed
        && (source.verificationProcesses?.length ?? 0) === 0
        && (snapshot.resources.verificationProcesses?.length ?? 0) === 0
        && snapshot.pendingGitOperations.length === 0
        && snapshot.pendingWorkspaceOperations.length === 0
        && db.prepare("SELECT id FROM attempts WHERE run_id=? AND status IN ('preparing','executing','verifying') LIMIT 1")
          .get(source.runId) === undefined;
      if (recordingFailedRecovery) {
        const context = db.prepare('SELECT status,planning_task_id,candidate_artifact_id FROM planning_contexts WHERE project_id=? AND run_id=?')
          .get(source.projectId, source.runId) as { status: string; planning_task_id: string; candidate_artifact_id: string | null } | undefined;
        if (!context || context.status !== 'open' || context.planning_task_id !== attempt.taskId || context.candidate_artifact_id !== null) {
          fail('planning_context_changed');
        }
        await confirmNoWriters();
        const workspace = await inspectSnapshot(source.projectId, attempt.featureId, input.codeBaseline!);
        await confirmNoWriters();
        // Startup recovery has already persisted stopConfirmed for this exact
        // process identity. Re-observe absence without sending another signal;
        // repeated recovery must remain idempotent after Host restart.
        const stopToken = await options.stopVerifier.verify(snapshot.resources, 'observe');
        if (stopToken === null) fail('planning_stop_unconfirmed');
        const fingerprint = seal(attempt.id, attempt.runId, session.id);
        if (fingerprint !== seal(attempt.id, attempt.runId, session.id)) fail('planning_recovery_facts_changed');
        const evidenceRef = await options.publish(source.projectId, {
          schemaVersion: 1, kind: 'planning-recording-failure-recovery',
          projectId: source.projectId, runId: source.runId, attemptId: attempt.id,
          status: 'reconciled', stopEvidenceRef: session.resultRef, workspace,
          recording: { status: 'partial', gaps: session.recordingGaps ?? ['recording_failed'] },
          taskPassed: false, newAttemptCreated: false, observedAtUtcMs: now(),
        });
        await inspectSnapshot(source.projectId, attempt.featureId, input.codeBaseline!);
        const dispatch = createSqliteDispatchRecovery(options.session, { nowUtcMs: now });
        options.session.transactWrite('PlanningRecovery.recordingFailure', () => {
          if (fingerprint !== seal(attempt.id, attempt.runId, session.id)) fail('planning_recovery_facts_changed');
          const timestamp = now();
          options.resources.releaseRecoveredStoppedInTransaction({ projectId: attempt.projectId,
            attemptId: attempt.id, owner: attempt.owner, hostInstanceId: attempt.hostInstanceId,
            executionVersion: attempt.executionVersion }, stopToken);
          // Dispatch settlement checks for any remaining workspace lease. The
          // lease release must therefore precede claim release in this same
          // transaction, otherwise the current quarantined group is reported
          // as an occupancy conflict.
          dispatch.releaseForAttempt({ id: attempt.id, project_id: attempt.projectId,
            feature_id: attempt.featureId, run_id: attempt.runId, owner_id: attempt.owner,
            host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion }, timestamp);
          db.prepare("UPDATE tasks SET status='pending',revision=revision+1,updated_at=? WHERE id=? AND status<>'pending'")
            .run(timestamp, attempt.taskId);
          db.prepare('UPDATE attempts SET diagnostic_ref=?,revision=revision+1,updated_at=? WHERE id=?')
            .run(evidenceRef, timestamp, attempt.id);
          const observation = { ...source, gaps: [], stopConfirmed: true, stopEvidenceRef: session.resultRef,
            observedAtUtcMs: timestamp, observationRevision: (source.observationRevision ?? 1) + 1,
            observationKind: 'reprobe', previousObservationAtUtcMs: source.observedAtUtcMs,
            phase: 'reprobed', evidenceRef };
          db.prepare(`INSERT INTO state_events (id,created_at,updated_at,revision,project_id,sequence,event_type,aggregate_type,
            aggregate_id,aggregate_revision,payload,occurred_at,run_id,attempt_id,execution_stage)
            VALUES (?,?,?,1,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM state_events),'work.recovery.updated','run',?,
            (SELECT revision FROM runs WHERE id=?),?,?,?,?,?)`)
            .run(randomUUID(), timestamp, timestamp, source.projectId, attempt.runId, attempt.runId,
              JSON.stringify(observation), timestamp, attempt.runId, attempt.id, attempt.executionStage);
        });
        return { status: 'reconciled' as const, gaps: [], evidenceRef, alreadyReconciled: false };
      }
      const unreleased = session?.runtime === 'pi' && attempt.status === 'interrupted'
        && attempt.executionStage === 'runtime'
        && snapshot.resources.processIdentity === null
        && snapshot.resources.leases.every(lease => lease.processIdentity === null);
      if (unreleased && session?.resultRef && attempt.invocationId
        && ['paused', 'interrupted'].includes(snapshot.runStatus)) {
        const dispatch = createSqliteDispatchRecovery(options.session, { nowUtcMs: now });
        const link = dispatch.link({ id: attempt.id, project_id: attempt.projectId, feature_id: attempt.featureId,
          run_id: attempt.runId, owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion });
        const expected = { projectId: attempt.projectId, attemptId: attempt.id, taskId: attempt.taskId, runId: attempt.runId,
          owner: attempt.owner, hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion,
          sessionId: session.id, invocationId: attempt.invocationId };
        const alreadyReleased = session.status === 'stopped' && snapshot.resources.leases.length === 0 && link.claim?.state === 'released';
        const context = db.prepare('SELECT status,planning_task_id,candidate_artifact_id FROM planning_contexts WHERE project_id=? AND run_id=?')
          .get(source.projectId, source.runId) as { status: string; planning_task_id: string; candidate_artifact_id: string | null } | undefined;
        if ((!alreadyReleased && (session.status !== 'ended' || snapshot.resources.leases.length !== 3))
          || snapshot.resources.leases.some(lease => lease.state !== 'quarantined') || link.gaps.length
          || !context || context.status !== 'open' || context.planning_task_id !== attempt.taskId || context.candidate_artifact_id !== null
          || source.verificationProcesses?.length || snapshot.resources.verificationProcesses?.length || snapshot.resources.managedProcesses?.length
          || snapshot.pendingGitOperations.length || snapshot.pendingWorkspaceOperations.length
          || db.prepare("SELECT id FROM attempts WHERE run_id=? AND status IN ('preparing','executing','verifying') LIMIT 1").get(source.runId)) fail('planning_unreleased_identity_unconfirmed');
        const fingerprint = seal(attempt.id, attempt.runId, session.id);
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
          (await options.artifacts.readVerifiedContent(source.projectId, session.resultRef)).content));
        if (body.kind !== 'runtime-settlement' || body.execution?.result !== null
          || body.execution?.failure?.reason !== 'runner_start_failed'
          || body.recording?.cleanupStatus !== 'confirmed' || !body.recording?.gaps?.includes('recovery:adapter_handoff_failed')
          || Object.entries(expected).some(([key, value]) => body.identity?.[key] !== value)) fail('planning_unreleased_settlement_unconfirmed');
        // The supervisor cannot receive workload argv until its identity is committed.
        // Missing identity alone is insufficient: also require a completed failed handoff,
        // a fresh writer census, an unchanged detached snapshot and a sealed transaction.
        await confirmNoWriters();
        const workspace = await inspectSnapshot(source.projectId, attempt.featureId, input.codeBaseline);
        await confirmNoWriters();
        if (fingerprint !== seal(attempt.id, attempt.runId, session.id)) fail('planning_recovery_facts_changed');
        if (alreadyReleased) return { status: 'reconciled' as const, gaps: [], evidenceRef: attempt.diagnosticRef, alreadyReconciled: true };
        const evidenceRef = await options.publish(source.projectId, { schemaVersion: 1, kind: 'planning-unreleased-recovery',
          ...expected, status: 'reconciled', basis: 'uncommitted_supervisor_identity_and_writer_census',
          originalSettlementRef: session.resultRef, workspace, taskPassed: false, newAttemptCreated: false, observedAtUtcMs: now() });
        await inspectSnapshot(source.projectId, attempt.featureId, input.codeBaseline);
        await confirmNoWriters();
        options.session.transactWrite('PlanningRecovery.unreleased', () => {
          if (fingerprint !== seal(attempt.id, attempt.runId, session.id)) fail('planning_recovery_facts_changed');
          const timestamp = now();
          const task = db.prepare('SELECT status,execution_version FROM tasks WHERE id=?').get(attempt.taskId) as { status: string; execution_version: number };
          if (!['running', 'pending', 'failed'].includes(task.status)
            || ![attempt.executionVersion, attempt.executionVersion + 1].includes(task.execution_version)) fail('planning_task_changed');
          db.prepare('DELETE FROM workspace_leases WHERE project_id=? AND owner_id=? AND host_instance_id=? AND execution_version=? AND process_identity IS NULL')
            .run(attempt.projectId, attempt.id, attempt.hostInstanceId, attempt.executionVersion);
          db.prepare("UPDATE sessions SET status='stopped',stopped_at=?,revision=revision+1,updated_at=? WHERE id=? AND status='ended'")
            .run(timestamp, timestamp, session.id);
          dispatch.releaseForAttempt({ id: attempt.id, project_id: attempt.projectId, feature_id: attempt.featureId,
            run_id: attempt.runId, owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion }, timestamp);
          db.prepare("UPDATE tasks SET status='pending',revision=revision+1,updated_at=? WHERE id=? AND status<>'pending'").run(timestamp, attempt.taskId);
          db.prepare("UPDATE runs SET status='paused',revision=revision+1,updated_at=? WHERE id=? AND status='interrupted'").run(timestamp, attempt.runId);
          db.prepare('UPDATE attempts SET diagnostic_ref=?,revision=revision+1,updated_at=? WHERE id=?').run(evidenceRef, timestamp, attempt.id);
          const observation = { ...source, gaps: [], stopConfirmed: true, stopEvidenceRef: session.resultRef,
            observedAtUtcMs: timestamp, observationRevision: (source.observationRevision ?? 1) + 1,
            observationKind: 'reprobe', previousObservationAtUtcMs: source.observedAtUtcMs, phase: 'reprobed', evidenceRef };
          db.prepare(`INSERT INTO state_events (id,created_at,updated_at,revision,project_id,sequence,event_type,aggregate_type,
            aggregate_id,aggregate_revision,payload,occurred_at,run_id,attempt_id,execution_stage)
            VALUES (?,?,?,1,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM state_events),'work.recovery.updated','run',?,
            (SELECT revision FROM runs WHERE id=?),?,?,?,?,?)`)
            .run(randomUUID(), timestamp, timestamp, source.projectId, attempt.runId, attempt.runId,
              JSON.stringify(observation), timestamp, attempt.runId, attempt.id, attempt.executionStage);
        });
        return { status: 'reconciled' as const, gaps: [], evidenceRef, alreadyReconciled: false };
      }
      if (!session || session.status !== 'stopped' || !session.resultRef || !attempt.invocationId
        || !['interrupted', 'failed'].includes(attempt.status) || !['paused', 'interrupted'].includes(snapshot.runStatus)) fail('planning_stop_unconfirmed');
      const workSession = session!;
      const context = db.prepare('SELECT * FROM planning_contexts WHERE project_id=? AND run_id=?')
        .get(source.projectId, source.runId) as { status: string; planning_task_id: string; candidate_artifact_id: string | null } | undefined;
      if (!context || context.status !== 'open' || context.planning_task_id !== attempt.taskId || context.candidate_artifact_id !== null) fail('planning_context_changed');
      if (source.verificationProcesses?.length || snapshot.resources.verificationProcesses?.length || snapshot.resources.managedProcesses?.length
        || snapshot.pendingGitOperations.length || snapshot.pendingWorkspaceOperations.length
        || db.prepare("SELECT id FROM attempts WHERE run_id=? AND status IN ('preparing','executing','verifying') LIMIT 1").get(source.runId)) fail('planning_occupancy_unresolved');
      const dispatch = createSqliteDispatchRecovery(options.session, { nowUtcMs: now });
      const link = dispatch.link({ id: attempt.id, project_id: attempt.projectId, feature_id: attempt.featureId,
        run_id: attempt.runId, owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion });
      if (link.gaps.length) fail(link.gaps[0]!);
      const fingerprint = seal(attempt.id, attempt.runId, workSession.id);
      const artifact = await options.artifacts.readVerifiedContent(source.projectId, workSession.resultRef!);
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(artifact.content));
      const expected = { projectId: attempt.projectId, attemptId: attempt.id, taskId: attempt.taskId, runId: attempt.runId,
        owner: attempt.owner, hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion,
        sessionId: workSession.id, invocationId: attempt.invocationId };
      if (Object.entries(expected).some(([key, value]) => body.identity?.[key] !== value)) fail('planning_settlement_identity_mismatch');
      if (body.kind !== 'runtime-settlement' || body.execution?.result?.terminal !== 'failed'
        || body.stop?.evidence?.confirmed !== true || body.stop?.failure != null
        || body.recording?.complete !== true || body.recording.failure != null
        || !Array.isArray(body.recording.gaps) || body.recording.gaps.length
        || body.recording.watermark !== workSession.recordingWatermark || workSession.recordingWatermark === null
        || workSession.recordingGaps === null || workSession.recordingGaps.length) fail('planning_settlement_incomplete');
      const recording = await inspectWorkRecordingRecovery({ identity: { projectId: source.projectId, sessionId: workSession.id,
        runId: attempt.runId, attemptId: attempt.id, invocationId: attempt.invocationId!, executionVersion: attempt.executionVersion },
        sessionStatus: workSession.status, sessionWatermark: workSession.recordingWatermark, sessionGaps: workSession.recordingGaps ?? [],
        settlementArtifactId: workSession.resultRef, messages: snapshot.recording.messages, manifests: snapshot.recording.manifests,
        artifacts: snapshot.artifacts, indexLimited: snapshot.recording.indexLimited }, options.artifacts);
      if (recording.status !== 'verified_prefix' || recording.gaps.length || recording.diagnostics.length
        || recording.verifiedThrough !== workSession.recordingWatermark) fail('planning_recording_unconfirmed');
      const workspace = await inspectSnapshot(source.projectId, attempt.featureId, input.codeBaseline);
      const stopToken = snapshot.resources.leases.length ? await options.stopVerifier.verify(snapshot.resources) : null;
      if (snapshot.resources.leases.length && stopToken === null) fail('planning_stop_unconfirmed');
      if (fingerprint !== seal(attempt.id, attempt.runId, workSession.id)) fail('planning_recovery_facts_changed');
      if (link.claim?.state === 'released' && source.stopConfirmed && source.stopEvidenceRef === workSession.resultRef
        && source.gaps.length === 0) return { status: 'reconciled' as const, gaps: [], evidenceRef: attempt.diagnosticRef, alreadyReconciled: true };
      const evidenceRef = await options.publish(source.projectId, { schemaVersion: 1, kind: 'planning-stopped-recovery',
        ...expected, stopEvidenceRef: workSession.resultRef, status: 'reconciled', workspace, recording,
        taskPassed: false, newAttemptCreated: false, observedAtUtcMs: now() });
      await inspectSnapshot(source.projectId, attempt.featureId, input.codeBaseline);
      options.session.transactWrite('PlanningRecovery.stopped', () => {
        if (fingerprint !== seal(attempt.id, attempt.runId, workSession.id)) fail('planning_recovery_facts_changed');
        const timestamp = now();
        const task = db.prepare('SELECT status,execution_version FROM tasks WHERE id=?').get(attempt.taskId) as { status: string; execution_version: number };
        if (!['running', 'pending', 'failed'].includes(task.status)
          || ![attempt.executionVersion, attempt.executionVersion + 1].includes(task.execution_version)) fail('planning_task_changed');
        if (stopToken !== null) options.resources.releaseRecoveredStoppedInTransaction({ projectId: attempt.projectId,
          attemptId: attempt.id, owner: attempt.owner, hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion }, stopToken);
        dispatch.releaseForAttempt({ id: attempt.id, project_id: attempt.projectId, feature_id: attempt.featureId,
          run_id: attempt.runId, owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion }, timestamp);
        db.prepare("UPDATE tasks SET status='pending',revision=revision+1,updated_at=? WHERE id=? AND status<>'pending'").run(timestamp, attempt.taskId);
        db.prepare("UPDATE runs SET status='paused',revision=revision+1,updated_at=? WHERE id=? AND status='interrupted'").run(timestamp, attempt.runId);
        db.prepare('UPDATE attempts SET diagnostic_ref=?,revision=revision+1,updated_at=? WHERE id=?').run(evidenceRef, timestamp, attempt.id);
        const observation = { ...source, gaps: [], stopConfirmed: true, stopEvidenceRef: workSession.resultRef,
          observedAtUtcMs: timestamp, observationRevision: (source.observationRevision ?? 1) + 1,
          observationKind: 'reprobe', previousObservationAtUtcMs: source.observedAtUtcMs,
          phase: 'reprobed', evidenceRef };
        db.prepare(`INSERT INTO state_events (id,created_at,updated_at,revision,project_id,sequence,event_type,aggregate_type,
          aggregate_id,aggregate_revision,payload,occurred_at,run_id,attempt_id,execution_stage)
          VALUES (?,?,?,1,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM state_events),'work.recovery.updated','run',?,
          (SELECT revision FROM runs WHERE id=?),?,?,?,?,?)`)
          .run(randomUUID(), timestamp, timestamp, source.projectId, attempt.runId, attempt.runId,
            JSON.stringify(observation), timestamp, attempt.runId, attempt.id, attempt.executionStage);
      });
      return { status: 'reconciled' as const, gaps: [], evidenceRef, alreadyReconciled: false };
    } catch (error) {
      const reason = error instanceof StorageError || error instanceof PublicError ? error.details?.reason : undefined;
      const gaps = [typeof reason === 'string' ? reason : 'planning_evidence_unconfirmed'];
      const evidenceRef = await options.publish(source.projectId, { schemaVersion: 1, kind: 'planning-stopped-recovery',
        projectId: source.projectId, runId: source.runId, attemptId: source.attemptId,
        status: 'quarantined', gaps, observedAtUtcMs: now() });
      options.session.transactWrite('PlanningRecovery.stopped.diagnostic', () => {
        db.prepare('UPDATE attempts SET diagnostic_ref=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?')
          .run(evidenceRef, now(), attempt.id, attempt.revision);
      });
      return { status: 'quarantined' as const, gaps, evidenceRef, alreadyReconciled: false };
    }
  }
  return { verifyWorkspace, reconcile: (source: WorkStartupRecoveryEvidence) => recover(source, false),
    resolve: (source: WorkStartupRecoveryEvidence) => recover(source, true) };
}
