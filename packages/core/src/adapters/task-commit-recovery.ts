import { readPreIntentTaskCommitInspection } from './sqlite/task-commit-inspection.js';
import { sameWorkResourceWriter } from '../application/work-resource-renewal.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { gitCommitSourceDigest } from '../application/controlled-git-commit.js';
import { readGitCommitInspection } from '../application/git-commit-evidence.js';
import { assertVerificationReuseIdentity } from '../application/task-verification-continue.js';
import { validateRuntimeExecutionResult, validateRuntimeStopEvidence } from '../ports/runtime-execution.js';
import { verificationCodeIdentity } from '../ports/verification-aggregate.js';
import { StorageError } from '../ports/errors.js';
import { isDeepStrictEqual } from 'node:util';
import { createSqliteAttemptAccess } from './sqlite/attempt-store.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { createSqliteDispatchRecovery } from './sqlite/dispatch-recovery.js';
import { createSqliteGitOperationStore } from './sqlite/git-operations.js';
import { readPendingTaskCommit } from './sqlite/pending-task-commit.js';
import type { createTaskPushRecovery } from './task-push-recovery.js';

/** Explicit delivery recovery reuses a stopped Runtime and its passed checks. */
export function createTaskCommitRecovery(deps: Parameters<typeof createTaskPushRecovery>[0]) {
  const db = deps.session.database;
  const attempts = createSqliteAttemptAccess(deps.session);
  const verification = createSqliteVerificationStore(deps.session);
  const operations = createSqliteGitOperationStore(deps.session);
  const verifier = createArtifactVerifier({ artifacts: deps.artifacts, files: deps.files, limits: { maxReadBytes: 4 * 1024 * 1024 } });
  const pending = new Map<string, Promise<boolean>>();
  const fail = (reason: string): never => {
    throw new StorageError('conflict', 'TaskCommit.recover', reason, { details: { reason } });
  };
  function candidate(projectId: string, runId: string, revision: number) {
    return readPendingTaskCommit(deps.session, projectId, runId, revision);
  }
  async function recover(projectId: string, runId: string, expectedRevision: number): Promise<boolean> {
    const saved = candidate(projectId, runId, expectedRevision);
    if (!saved) return false;
    const attempt = attempts.getAttempt(projectId, saved.id);
    const identity = { projectId, attemptId: attempt.id, owner: attempt.owner,
      hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion };
    const dispatchIdentity = { id: attempt.id, project_id: projectId, feature_id: attempt.featureId, run_id: runId,
      owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion };
    const dispatch = createSqliteDispatchRecovery(deps.session);
    if (dispatch.link(dispatchIdentity).gaps.length) fail('task_commit_dispatch_unresolved');
    const resources = deps.resources.read(identity);
    const stopToken = resources.leases.length === 3 && await deps.stopVerifier.verify(resources, 'observe');
    if (!stopToken) fail('task_commit_stop_unconfirmed');
    const batch = verification.getVerificationBatch(projectId, saved.batchId);
    assertVerificationReuseIdentity(batch, batch.codeDigest);
    const runtime = JSON.parse(Buffer.from((await verifier.readVerifiedContent(projectId, attempt.diagnosticRef!)).content).toString('utf8'));
    if (runtime.kind !== 'runtime-settlement' || runtime.execution?.failure !== null || runtime.recording?.complete !== true
      || runtime.identity?.projectId !== projectId
      || runtime.identity?.taskId !== attempt.taskId || runtime.identity?.runId !== runId
      || runtime.identity?.attemptId !== attempt.id || runtime.identity?.executionVersion !== attempt.executionVersion
      || runtime.identity?.owner !== attempt.owner || runtime.identity?.hostInstanceId !== attempt.hostInstanceId
      || runtime.identity?.sessionId !== attempt.sessionId || runtime.identity?.invocationId !== attempt.invocationId) fail('task_commit_runtime_evidence_invalid');
    const result = validateRuntimeExecutionResult(runtime.execution.result);
    const stopped = validateRuntimeStopEvidence(runtime.stop.evidence);
    if (result.terminal !== 'completed' || result.exitCode !== 0 || !stopped.confirmed) fail('task_commit_runtime_not_stopped');
    const workspace = db.prepare('SELECT * FROM managed_workspaces WHERE project_id=? AND feature_id=?')
      .get(projectId, attempt.featureId) as Record<string, string | number> | undefined;
    if (!workspace) fail('task_commit_workspace_missing');
    const baseline = { repositoryBindingId: String(workspace!.repository_binding_id),
      repositoryBindingRevision: Number(workspace!.repository_binding_revision), repoIdentity: String(workspace!.repo_identity),
      canonicalPath: String(workspace!.canonical_path), gitCommonDir: String(workspace!.git_common_dir),
      branch: String(workspace!.branch), baseCommit: String(workspace!.base_commit) };
    const inspector = await deps.inspectorFor(projectId);
    const inspected = await inspector.inspect(baseline);
    const lastCommit = db.prepare(`SELECT id FROM git_operations WHERE project_id=? AND attempt_id=? AND run_id=?
      AND operation_type='task_commit' ORDER BY created_at DESC,rowid DESC LIMIT 1`)
      .get(projectId, attempt.id, runId) as { id: string } | undefined;
    let verifiedSource = inspected;
    if (lastCommit) {
      if (db.prepare(`SELECT id FROM git_operations WHERE project_id=? AND attempt_id=? AND run_id=?
        AND operation_type='task_commit' AND status='pending' AND id<>? LIMIT 1`)
        .get(projectId, attempt.id, runId, lastCommit.id)) fail('task_commit_intent_ambiguous');
      const operation = operations.getGitOperation(projectId, lastCommit.id);
      if (operation.status === 'failed' && inspected.repository.headCommit !== operation.intent.expectedHead) {
        fail('task_commit_source_changed');
      }
      const original = await readGitCommitInspection(operation.intent, verifier);
      if (!original || gitCommitSourceDigest(original) !== gitCommitSourceDigest(inspected)) return fail('task_commit_source_changed');
      verifiedSource = original;
    }
    if (!lastCommit && verificationCodeIdentity(inspected).codeDigest !== batch.codeDigest) {
      verifiedSource = await readPreIntentTaskCommitInspection(deps.session, deps.files,
        { projectId, attemptId: attempt.id, codeDigest: batch.codeDigest, current: inspected })
        ?? fail('task_commit_source_changed');
    }
    const code = verificationCodeIdentity(verifiedSource, { executionDigest: batch.policyDigest });
    const recorded = JSON.parse(Buffer.from((await verifier.readVerifiedContent(projectId, attempt.codeRef!)).content).toString('utf8'));
    if (recorded.kind !== 'workspace-code-identity' || recorded.attemptId !== attempt.id || recorded.taskId !== attempt.taskId
      || recorded.runId !== runId || recorded.verificationBatchId !== batch.id || recorded.codeDigest !== code.codeDigest
      || batch.codeDigest !== code.codeDigest || recorded.headCommit !== code.headCommit) fail('task_commit_source_changed');
    let admitted = false;
    const assertCurrent = () => {
      const run = db.prepare(`SELECT r.revision,r.status,r.pause_requested_at,
        p.status AS parent_status,p.pause_requested_at AS parent_pause_requested_at
        FROM runs r JOIN execution_batches p ON p.project_id=r.project_id AND p.id=r.batch_id
        WHERE r.project_id=? AND r.id=?`)
        .get(projectId, runId) as { revision: number; status: string; pause_requested_at: number | null;
          parent_status: string; parent_pause_requested_at: number | null } | undefined;
      const current = attempts.getAttempt(projectId, attempt.id);
      if (!run || run.revision !== expectedRevision || run.status !== 'paused' || run.pause_requested_at !== null
        || run.parent_pause_requested_at !== null || !['queued', 'running', 'paused'].includes(run.parent_status)
        || current.status !== 'verifying' || current.executionVersion !== attempt.executionVersion
        || current.owner !== attempt.owner || current.hostInstanceId !== attempt.hostInstanceId
        || (!admitted && !candidate(projectId, runId, expectedRevision))
        || dispatch.link(dispatchIdentity).gaps.length) fail('task_commit_recovery_stale');
    };
    assertCurrent();
    // Startup quarantines old writers. Re-admit only this stopped, verified
    // commit under the same identity; the Attempt remains in verification.
    deps.session.transactWrite('TaskCommit.holdStoppedResources', () => {
      assertCurrent();
      const at = (deps.nowMs ?? Date.now)();
      if (!sameWorkResourceWriter(deps.resources.read(identity), resources)
        || !isDeepStrictEqual(deps.stopVerifier.inspect(stopToken), resources)) fail('task_commit_resources_changed');
      db.prepare(`UPDATE workspace_leases SET state='held', lease_until=MAX(lease_until, ?),
        revision=revision+1, updated_at=MAX(updated_at, ?) WHERE project_id=? AND owner_id=?
        AND host_instance_id=? AND execution_version=? AND state IN ('held','quarantined')`)
        .run(at + 300_000, at, projectId,
          attempt.id, attempt.hostInstanceId, attempt.executionVersion);
      db.prepare(`UPDATE attempts SET lease_until=MAX(lease_until, ?), revision=revision+1,
        updated_at=MAX(updated_at, ?) WHERE project_id=? AND id=? AND status='verifying'`)
        .run(at + 300_000, at, projectId, attempt.id);
    });
    admitted = true;
    let completed;
    try { completed = await deps.completion().complete({ identity, taskId: attempt.taskId, runId,
      verificationBatchId: batch.id, commitRecovery: true, assertDeliveryCurrent: assertCurrent,
      observation: { runtime: { result, stopped }, workspaceHeld: true, beforeIdentity: code, afterIdentity: code, testCounts: {} }, failures: {} });
      if (completed.receipt.status !== 'succeeded' || !completed.stopConfirmed) fail('task_commit_completion_not_applied');
    } catch (error) {
      if (attempts.getAttempt(projectId, attempt.id).status === 'verifying') {
        deps.session.transactWrite('TaskCommit.quarantineFailedRecovery', () => {
          deps.resources.quarantineInTransaction(identity);
          if (error instanceof StorageError && error.operation === 'Git.autoPush'
            && ['remote_before', 'push', 'remote_after'].includes(String(error.details?.stage))
            && db.prepare(`SELECT id FROM git_operations WHERE project_id=? AND attempt_id=?
              AND operation_type='task_commit' AND status IN ('succeeded','no_change')`).get(projectId, attempt.id)) {
            const cause = typeof error.details?.causeReason === 'string'
              && /^[a-z][a-z0-9_]{0,63}$/.test(error.details.causeReason) ? error.details.causeReason : 'unknown';
            db.prepare(`UPDATE runs SET reason=?, revision=revision+1, updated_at=MAX(updated_at, ?)
              WHERE project_id=? AND id=? AND revision=? AND status='paused' AND pause_requested_at IS NULL`)
              .run(`auto_push_${error.details?.stage}_${cause}`, (deps.nowMs ?? Date.now)(), projectId, runId, expectedRevision);
          }
        });
      }
      throw error;
    }
    deps.session.transactWrite('TaskCommit.releaseDispatch', () => dispatch.releaseForAttempt(dispatchIdentity, (deps.nowMs ?? Date.now)()));
    return true;
  }
  return { recover(projectId: string, runId: string, revision: number): Promise<boolean> {
    const key = `${projectId}:${runId}`;
    const existing = pending.get(key);
    if (existing) return existing;
    const work = recover(projectId, runId, revision).finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
  } };
}
