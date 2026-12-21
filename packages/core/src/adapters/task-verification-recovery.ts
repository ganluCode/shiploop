import { sameWorkResourceWriter } from '../application/work-resource-renewal.js';
import { classifyCheckFailures } from '../application/code-attempt-budget.js';
import { runDeadlineUtcMs } from '../ports/execution-time-limits.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { createNodeTaskVerificationExecutor } from '../application/node-task-verification.js';
import { verifyFeaturePlanApprovalInTransaction } from '../application/plan-approval-verification.js';
import { assertVerificationReuseIdentity } from '../application/task-verification-continue.js';
import { validateRuntimeExecutionResult, validateRuntimeStopEvidence } from '../ports/runtime-execution.js';
import { verificationCodeIdentity } from '../ports/verification-aggregate.js';
import { StorageError } from '../ports/errors.js';
import { isPlanningAttemptSnapshot } from '../ports/attempt-store.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import { inspectInputPrerequisites } from './fs/input-prerequisites.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createSqliteAttemptAccess } from './sqlite/attempt-store.js';
import { createSqliteDispatchRecovery } from './sqlite/dispatch-recovery.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { readPendingTaskVerification } from './sqlite/pending-task-verification.js';
import { selectFrozenTaskChecks, taskVerificationFailureReason } from './work-task-verification.js';
import type { createTaskPushRecovery } from './task-push-recovery.js';

/** Retry only an interrupted, unsettled verifier under its original Runtime identity. */
export function createTaskVerificationRecovery(deps: Parameters<typeof createTaskPushRecovery>[0]) {
  const db = deps.session.database;
  const attempts = createSqliteAttemptAccess(deps.session);
  const verification = createSqliteVerificationStore(deps.session);
  const atomic = createSqliteAtomicCommandStore(deps.session);
  const artifacts = createArtifactVerifier({ artifacts: deps.artifacts, files: deps.files, limits: { maxReadBytes: 4_000_000 } });
  const inflight = new Map<string, Promise<boolean>>();
  const now = deps.nowMs ?? Date.now;
  const fail = (reason: string): never => {
    throw new StorageError('conflict', 'TaskVerification.recover', reason, { details: { reason } });
  };
  async function recover(projectId: string, runId: string, expectedRevision: number) {
    const saved = readPendingTaskVerification(deps.session, projectId, runId, expectedRevision);
    if (!saved) return false;
    const attempt = attempts.getAttempt(projectId, saved.id);
    const settled = attempt.status === 'failed';
    if (isPlanningAttemptSnapshot(attempt.inputSnapshot)) return false;
    const savedApproval = attempt.inputSnapshot.approval;
    const identity = { projectId, attemptId: attempt.id, owner: attempt.owner,
      hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion };
    const dispatchIdentity = { id: attempt.id, project_id: projectId, feature_id: attempt.featureId, run_id: runId,
      owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion };
    const dispatch = createSqliteDispatchRecovery(deps.session);
    if (dispatch.link(dispatchIdentity).gaps.length) fail('verification_dispatch_unresolved');
    const resources = deps.resources.readForRecovery(identity);
    const stop = resources.leases.length === 3 && await deps.stopVerifier.verify(resources, 'observe');
    if (!stop) fail('verification_stop_unconfirmed');
    const prior = saved.batchId ? verification.getVerificationBatch(projectId, saved.batchId) : undefined;
    if (!settled && prior) assertVerificationReuseIdentity(prior, prior.codeDigest, true);
    // Settled recovery executes the frozen checks again in the current trusted
    // Host environment; the old batch environment is historical evidence and
    // must not block an explicitly authorized repair.
    const read = async (ref: string) => JSON.parse(Buffer.from((await artifacts.readVerifiedContent(projectId, ref)).content).toString('utf8'));
    const snapshot = await read(attempt.inputSnapshot.group.snapshot.artifactId);
    const designItems = (snapshot.task?.acceptance?.criteria ?? []).filter((item: string) => item.startsWith('[design:'));
    if (!prior && !designItems.length) return fail('design_snapshot_missing');
    // A pre-batch interruption cannot prove coverage. The recovery batch can
    // settle the original Attempt for rework, never authorize a commit.
    const batch = prior ?? { policyDigest: savedApproval.checkPolicyDigest, codeDigest: null,
      environmentSummary: { runner: 'node', nodeVersion: process.version, platform: process.platform,
        designFailures: designItems.map((_: string, index: number) => index + 1), designCriteriaCount: designItems.length } };
    const runtime = await read(attempt.diagnosticRef!);
    if (snapshot.projectId !== projectId || snapshot.taskId !== attempt.taskId
      || snapshot.checkPolicy?.digest !== batch.policyDigest
      || runtime.kind !== 'runtime-settlement' || runtime.execution?.failure !== null || runtime.recording?.complete !== true
      || runtime.identity?.projectId !== projectId || runtime.identity?.taskId !== attempt.taskId
      || runtime.identity?.runId !== runId || runtime.identity?.attemptId !== attempt.id
      || runtime.identity?.executionVersion !== attempt.executionVersion || runtime.identity?.owner !== attempt.owner
      || runtime.identity?.hostInstanceId !== attempt.hostInstanceId || runtime.identity?.sessionId !== attempt.sessionId
      || runtime.identity?.invocationId !== attempt.invocationId) fail('verification_runtime_evidence_invalid');
    const result = validateRuntimeExecutionResult(runtime.execution.result);
    const stopped = validateRuntimeStopEvidence(runtime.stop.evidence);
    if (result.terminal !== 'completed' || result.exitCode !== 0 || !stopped.confirmed) fail('verification_runtime_not_stopped');
    const checks = selectFrozenTaskChecks(snapshot.checkPolicy.copy, attempt.taskId, attempt.featureId);
    const workspace = db.prepare('SELECT * FROM managed_workspaces WHERE project_id=? AND feature_id=?')
      .get(projectId, attempt.featureId) as Record<string, string | number> | undefined;
    if (!workspace) fail('verification_workspace_missing');
    const baseline = { repositoryBindingId: String(workspace!.repository_binding_id),
      repositoryBindingRevision: Number(workspace!.repository_binding_revision), repoIdentity: String(workspace!.repo_identity),
      canonicalPath: String(workspace!.canonical_path), gitCommonDir: String(workspace!.git_common_dir),
      branch: String(workspace!.branch), baseCommit: String(workspace!.base_commit) };
    const inspector = await deps.inspectorFor(projectId);
    const before = verificationCodeIdentity(await inspector.inspect(baseline), { executionDigest: batch.policyDigest });
    if (prior && before.codeDigest !== batch.codeDigest && designItems.length)
      fail('design_review_source_changed');
    if (prior && before.codeDigest !== batch.codeDigest && !settled) {
      fail('verification_source_changed');
    }
    // An explicitly recovered, stopped verification Attempt may have a new
    // workspace digest after an authorized source repair. Re-run the frozen
    // checks against the current digest; never reuse the old pass evidence.
    if ((await inspectInputPrerequisites(baseline.canonicalPath,
      snapshot.checkPolicy.copy?.inputPrerequisitesByTask?.[attempt.taskId] ?? [])).length) fail('verification_input_unavailable');
    let admitted = false;
    const authorize = (tx: CommandTransaction) => {
      const run = tx.getExecutionRun(projectId, runId);
      const parent = tx.getExecutionBatch(projectId, run.batchId);
      tx.getTask(projectId, attempt.taskId);
      const task = db.prepare('SELECT status,manual_block,execution_version FROM tasks WHERE project_id=? AND id=?')
        .get(projectId, attempt.taskId) as { status: string; manual_block: number; execution_version: number };
      const current = attempts.getAttempt(projectId, attempt.id);
      const approval = verifyFeaturePlanApprovalInTransaction(tx, projectId, attempt.featureId);
      if (tx.getProject(projectId).status !== 'active' || run.status !== 'paused' || run.revision !== expectedRevision
        || ![settled ? 'infrastructure_error' : 'task_verification_failed', 'verification_infrastructure_error',
          'design_read_evidence_missing', 'design_review_evidence_missing'].includes(run.reason ?? '')
        || run.pauseRequestedAtUtcMs !== null
        || !['queued', 'running'].includes(parent.status) || parent.pauseRequestedAtUtcMs !== null
        || task.status !== (settled ? 'pending' : 'running') || task.manual_block !== 0 || task.execution_version !== attempt.executionVersion
        || current.status !== attempt.status || current.owner !== attempt.owner || current.hostInstanceId !== attempt.hostInstanceId
        || current.executionVersion !== attempt.executionVersion || dispatch.link(dispatchIdentity).gaps.length
        || (!admitted && !readPendingTaskVerification(deps.session, projectId, runId, expectedRevision))) fail('verification_recovery_stale');
      if (!approval.validity.valid || approval.planDigest !== savedApproval.planDigest
        || approval.currentDecision?.id !== savedApproval.decisionId
        || savedApproval.checkPolicyDigest !== batch.policyDigest
        || tx.listTaskApprovalItems(projectId, attempt.taskId).some(item => item.kind === 'block' && item.status !== 'unblocked'
          || item.kind === 'approval' && (item.status !== 'approved' || item.decisionCodeDigest !== before.codeDigest))) fail('verification_authorization_changed');
      const startedAt = run.startedAtUtcMs ?? (db.prepare(`SELECT MIN(s.started_at) AS at FROM sessions s
        JOIN attempts a ON a.project_id=s.project_id AND a.id=s.attempt_id WHERE a.project_id=? AND a.run_id=?`)
        .get(projectId, runId) as { at: number | null }).at;
      const deadline = Math.min(parent.deadlineAtUtcMs, runDeadlineUtcMs({ ...run, startedAtUtcMs: startedAt }, now()));
      if (deadline <= now()) fail('verification_parent_deadline');
      return deadline;
    };
    const assertCurrent = (tx?: CommandTransaction) => tx ? authorize(tx)
      : atomic.transact('TaskVerification.recoveryAuthorize', authorize);
    const deadline = assertCurrent();
    atomic.transact('TaskVerification.holdStoppedResources', tx => {
      assertCurrent(tx);
      if (!sameWorkResourceWriter(deps.resources.readForRecovery(identity), resources)
        || !isDeepStrictEqual(deps.stopVerifier.inspect(stop), resources)) fail('verification_resources_changed');
      const timestamp = now();
      const leaseUntil = Math.max(timestamp + 300_000, attempt.leaseUntilUtcMs,
        ...resources.leases.map(lease => lease.leaseUntilUtcMs));
      db.prepare(`UPDATE workspace_leases SET state='held',lease_until=?,revision=revision+1,
        updated_at=MAX(updated_at,?) WHERE project_id=? AND owner_id=? AND host_instance_id=? AND execution_version=?
        AND state IN ('held','quarantined')`).run(leaseUntil, timestamp, projectId, attempt.id, attempt.hostInstanceId, attempt.executionVersion);
      db.prepare(`UPDATE attempts SET lease_until=?,revision=revision+1,updated_at=MAX(updated_at,?)
        WHERE project_id=? AND id=? AND status=?`).run(leaseUntil, timestamp, projectId, attempt.id, attempt.status);
    });
    admitted = true;
    try {
      const cwd = createBaselineWorkspaceReader();
      const executor = createNodeTaskVerificationExecutor({ atomic, verification, processes: deps.processes,
        artifacts: deps.artifacts, files: deps.files, stopControl: deps.stopControl, reportTargets: 'check',
        confirmProcessIdentity: async process => { assertCurrent(); await deps.confirmProcessIdentity(projectId, process); },
        resolveCwd: async ref => {
          assertCurrent();
          const resolved = await cwd.resolveContainedCwd(baseline.canonicalPath, ref);
          if (resolved.status !== 'inside') return fail('verification_cwd_unavailable');
          return resolved.canonicalPath;
        },
        resolveEnvironment: ref => { if (ref !== null) fail('verification_environment_unavailable'); return {}; },
      });
      const checked = await executor.start({ projectId, featureId: attempt.featureId, runId, taskId: attempt.taskId,
        attemptId: attempt.id, executionVersion: attempt.executionVersion, batchId: randomUUID(),
        operation: settled ? 'TaskVerification.settledRecovery' : 'TaskVerification.recovery',
        evidenceOperationId: randomUUID(), codeDigest: before.codeDigest,
        policyDigest: batch.policyDigest, environmentSummary: batch.environmentSummary, deadlineUtcMs: deadline,
        plan: { status: 'ready', selectedChecks: checks }, targets: checks.map(check => check.checkKey),
        assertCurrentIdentity: async () => { assertCurrent();
          return verificationCodeIdentity(await inspector.inspect(baseline)).codeDigest === before.codeDigest; },
      });
      const after = verificationCodeIdentity(await inspector.inspect(baseline), { executionDigest: batch.policyDigest });
      assertCurrent();
      if (settled && after.codeDigest !== before.codeDigest) fail('verification_source_changed');
      if (settled && (checked.status === 'inconclusive' || checked.results.some(check => check.reason === 'required_test_missing'))) {
        // Preserve the inconclusive check and let ordinary resume independently
        // verify the stopped writer and decide whether a new Attempt is safe.
        atomic.transact('TaskVerification.quarantineInconclusiveRecovery', tx => {
          assertCurrent(tx);
          deps.resources.quarantineInTransaction(identity);
        });
        return false;
      }
      if (settled && checked.status !== 'passed') fail('verification_recheck_not_passed');
      const completed = await deps.completion().complete({ identity, taskId: attempt.taskId, runId,
        verificationBatchId: checked.batchId, verificationRecovery: true, assertDeliveryCurrent: assertCurrent,
        observation: { runtime: { result, stopped }, workspaceHeld: true, beforeIdentity: before, afterIdentity: after,
          testCounts: Object.fromEntries(checked.results.filter(check => check.testCount !== null).map(check => [check.checkKey, check.testCount!])) },
        failures: classifyCheckFailures(checked.results),
      });
      if (completed.receipt.disposition === 'ignored') fail('verification_completion_not_applied');
      if (!completed.stopConfirmed) fail('verification_completion_stop_unconfirmed');
      if (completed.receipt.status === 'verifying') fail('verification_completion_awaiting_approval');
      if (!settled) deps.session.transactWrite('TaskVerification.releaseDispatch', () => dispatch.releaseForAttempt(dispatchIdentity, now()));
      return true;
    } catch (error) {
      if (attempts.getAttempt(projectId, attempt.id).status === attempt.status && deps.resources.read(identity).leases.length > 0) {
        deps.session.transactWrite('TaskVerification.quarantineFailedRecovery', () => {
          deps.resources.quarantineInTransaction(identity);
          // A later delivery failure must remain eligible for the existing
          // commit/push recovery paths, without repeating these checks again.
          const reason = taskVerificationFailureReason(error);
          if (reason.startsWith('task_commit_') || reason.startsWith('auto_push_')) {
            db.prepare(`UPDATE runs SET reason=?,revision=revision+1,updated_at=MAX(updated_at,?)
              WHERE project_id=? AND id=? AND revision=? AND status='paused' AND pause_requested_at IS NULL`)
              .run(reason, now(), projectId, runId, expectedRevision);
          }
        });
      }
      throw error;
    }
  }
  return { recover(projectId: string, runId: string, revision: number): Promise<boolean> {
    const key = `${projectId}:${runId}`;
    const existing = inflight.get(key);
    if (existing) return existing;
    const work = recover(projectId, runId, revision).finally(() => inflight.delete(key));
    inflight.set(key, work);
    return work;
  } };
}
