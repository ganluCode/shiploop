import { createArtifactVerifier } from '../application/artifact-verify.js';
import { runDeadlineUtcMs } from '../ports/execution-time-limits.js';
import { readGitCommitInspection } from '../application/git-commit-evidence.js';
import { assertVerificationReuseIdentity } from '../application/task-verification-continue.js';
import { gitCommitSourceDigest } from '../application/controlled-git-commit.js';
import { validateRuntimeExecutionResult, validateRuntimeStopEvidence } from '../ports/runtime-execution.js';
import { verificationCodeIdentity } from '../ports/verification-aggregate.js';
import { StorageError } from '../ports/errors.js';
import { randomUUID } from 'node:crypto';
import { createNodeTaskVerificationExecutor } from '../application/node-task-verification.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import type { CommandProcessPort, CommandProcessIdentity } from '../ports/command-process.js';
import type { VerificationStopControl } from '../ports/verification-stop.js';
import { createSqliteAttemptAccess } from './sqlite/attempt-store.js';
import { createSqliteGitOperationStore } from './sqlite/git-operations.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { createSqliteDispatchRecovery } from './sqlite/dispatch-recovery.js';
import { readPendingTaskPush } from './sqlite/pending-task-push.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { WorkspaceInspector } from '../ports/workspace-inspector.js';
import type { WorkResourceAccess, WorkResourceStopVerifier } from '../ports/work-resources.js';
import type { TaskVerificationCompletionService } from '../application/task-verification-completion.js';

/** Only explicit resume can retry a stopped, already committed Task's delivery. */
export function createTaskPushRecovery(deps: {
  session: SqliteStorageSession; artifacts: ArtifactStore; files: ArtifactFileStore;
  resources: WorkResourceAccess; stopVerifier: WorkResourceStopVerifier;
  inspectorFor(projectId: string): Promise<WorkspaceInspector>;
  completion(): TaskVerificationCompletionService;
  processes: CommandProcessPort; stopControl: VerificationStopControl;
  confirmProcessIdentity(projectId: string, process: CommandProcessIdentity): Promise<CommandProcessIdentity>;
  nowMs?: () => number;
}) {
  const db = deps.session.database;
  const verifier = createArtifactVerifier({ artifacts: deps.artifacts, files: deps.files, limits: { maxReadBytes: 4 * 1024 * 1024 } });
  const attempts = createSqliteAttemptAccess(deps.session);
  const verification = createSqliteVerificationStore(deps.session);
  const operations = createSqliteGitOperationStore(deps.session);
  const fail = (reason: string): never => { throw new StorageError('conflict', 'TaskPush.recover', reason, { details: { reason } }); };
  const inflight = new Map<string, Promise<boolean>>();
  async function recover(projectId: string, runId: string, expectedRevision: number) {
    const run = db.prepare('SELECT project_id,revision FROM runs WHERE id=?').get(runId) as { project_id: string; revision: number } | undefined;
    if (run?.project_id !== projectId || run.revision !== expectedRevision) fail('task_push_recovery_stale_revision');
    // A historical push intent may remain attached to a verifying Attempt after
    // delivery has already completed. It is no longer a recovery candidate once
    // the Task is passed; otherwise a repeated recovery-only command can replay
    // the old intent and surface a misleading stale revision.
    const rows = db.prepare(`SELECT a.id FROM attempts a
      JOIN tasks t ON t.project_id=a.project_id AND t.id=a.task_id
      WHERE a.project_id=? AND a.run_id=? AND a.status='verifying' AND t.status='running' LIMIT 2`)
      .all(projectId, runId) as { id: string }[];
    if (rows.length !== 1) return false;
    const pending = readPendingTaskPush(deps.session, projectId, rows[0]!.id);
    if (!pending) return false;
    const attempt = attempts.getAttempt(projectId, rows[0]!.id);
    const dispatchIdentity = { id: attempt.id, project_id: projectId, feature_id: attempt.featureId, run_id: runId,
      owner_id: attempt.owner, host_instance_id: attempt.hostInstanceId, execution_version: attempt.executionVersion };
    const dispatch = createSqliteDispatchRecovery(deps.session);
    if (dispatch.link(dispatchIdentity).gaps.length > 0) fail('task_push_dispatch_ownership_unresolved');
    const identity = { projectId, attemptId: attempt.id, owner: attempt.owner,
      hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion };
    const resources = deps.resources.read(identity);
    if (resources.leases.length !== 3 || !await deps.stopVerifier.verify(resources, 'observe')) fail('task_push_stop_unconfirmed');
    const batch = verification.getVerificationBatch(projectId, pending.verificationBatchId);
    let recheckEnvironment = false;
    try { assertVerificationReuseIdentity(batch, batch.codeDigest); } catch { recheckEnvironment = true; }
    const operation = operations.getGitOperation(projectId, pending.operationId);
    const original = await readGitCommitInspection(operation.intent, verifier);
    if (!original) fail('task_push_inspection_missing');
    const baseline = {
      repositoryBindingId: original!.repository.repositoryBindingId,
      repositoryBindingRevision: original!.repository.repositoryBindingRevision,
      repoIdentity: original!.repository.repoIdentity, canonicalPath: original!.repository.canonicalPath,
      gitCommonDir: original!.repository.gitCommonDir, branch: original!.repository.branch,
      baseCommit: original!.repository.baseCommit,
    };
    const current = await (await deps.inspectorFor(projectId)).inspect(baseline);
    if (current.repository.headCommit !== operation.actualCommit || gitCommitSourceDigest(current) !== gitCommitSourceDigest(original!)) fail('task_push_source_changed');
    const runtime = JSON.parse(Buffer.from((await verifier.readVerifiedContent(projectId, attempt.diagnosticRef!)).content).toString('utf8'));
    if (runtime.kind !== 'runtime-settlement' || runtime.execution?.failure !== null || runtime.recording?.complete !== true
      || runtime.identity?.projectId !== projectId || runtime.identity?.taskId !== attempt.taskId || runtime.identity?.runId !== runId
      || runtime.identity?.attemptId !== attempt.id || runtime.identity?.executionVersion !== attempt.executionVersion
      || runtime.identity?.owner !== attempt.owner || runtime.identity?.hostInstanceId !== attempt.hostInstanceId
      || runtime.identity?.sessionId !== attempt.sessionId || runtime.identity?.invocationId !== attempt.invocationId) fail('task_push_runtime_evidence_invalid');
    const result = validateRuntimeExecutionResult(runtime.execution.result);
    const stopped = validateRuntimeStopEvidence(runtime.stop.evidence);
    if (result.terminal !== 'completed' || result.exitCode !== 0 || !stopped.confirmed) fail('task_push_runtime_not_stopped');
    const code = verificationCodeIdentity(original!, { executionDigest: batch.policyDigest });
    if (code.codeDigest !== batch.codeDigest) fail('task_push_code_identity_changed');
    const recordedCode = JSON.parse(Buffer.from((await verifier.readVerifiedContent(projectId, attempt.codeRef!)).content).toString('utf8'));
    if (recordedCode.kind !== 'workspace-code-identity' || recordedCode.attemptId !== attempt.id
      || recordedCode.taskId !== attempt.taskId || recordedCode.runId !== runId || recordedCode.verificationBatchId !== batch.id
      || recordedCode.codeDigest !== batch.codeDigest || recordedCode.headCommit !== operation.intent.expectedHead) fail('task_push_code_evidence_invalid');
    const assertCurrent = () => {
      const currentRun = db.prepare('SELECT revision FROM runs WHERE id=?').get(runId) as { revision: number };
      if (currentRun.revision !== expectedRevision || !readPendingTaskPush(deps.session, projectId, attempt.id)) fail('task_push_recovery_stale_revision');
      if (dispatch.link(dispatchIdentity).gaps.length > 0) fail('task_push_dispatch_ownership_unresolved');
    };
    assertCurrent();
    if (recheckEnvironment) {
      // Older automatic batches did not persist Node identity. Do not invent it:
      // run the same frozen local checks now and retain a separate verification batch.
      const checks = batch.checkSnapshot.filter(check => batch.selection.selectedCheckKeys.includes(check.checkKey));
      if (!checks.some(check => check.required) || checks.some(check => check.environmentRef !== null)) fail('task_push_environment_unavailable');
      const now = (deps.nowMs ?? Date.now)();
      const deadline = createSqliteAtomicCommandStore(deps.session).transact('TaskPush.recoveryDeadline', tx => {
        const run = tx.getExecutionRun(projectId, runId);
        const parent = tx.getExecutionBatch(projectId, run.batchId);
        return Math.min(parent.deadlineAtUtcMs, runDeadlineUtcMs(run, now));
      });
      if (deadline <= now) fail('task_push_parent_deadline');
      const cwdReader = createBaselineWorkspaceReader();
      const inspector = await deps.inspectorFor(projectId);
      const executor = createNodeTaskVerificationExecutor({ atomic: createSqliteAtomicCommandStore(deps.session),
        verification, processes: deps.processes, reportTargets: 'check', artifacts: deps.artifacts, files: deps.files,
        stopControl: deps.stopControl, confirmProcessIdentity: async process => { assertCurrent(); await deps.confirmProcessIdentity(projectId, process); },
        resolveCwd: async ref => {
          assertCurrent();
          const cwd = await cwdReader.resolveContainedCwd(current.repository.canonicalPath, ref);
          if (cwd.status !== 'inside') return fail('task_push_check_cwd_unavailable');
          return cwd.canonicalPath;
        }, resolveEnvironment: ref => { if (ref !== null) fail('task_push_environment_unavailable'); return {}; },
      });
      const checked = await executor.start({ projectId, featureId: attempt.featureId, runId, taskId: attempt.taskId,
        attemptId: attempt.id, executionVersion: attempt.executionVersion, batchId: randomUUID(),
        operation: 'TaskPush.revalidate', evidenceOperationId: randomUUID(), codeDigest: verificationCodeIdentity(current).codeDigest,
        policyDigest: batch.policyDigest, environmentSummary: { ...batch.environmentSummary, runner: 'node', nodeVersion: process.version, platform: process.platform },
        deadlineUtcMs: deadline, plan: { status: 'ready', selectedChecks: checks }, targets: checks.map(check => check.checkKey),
        assertCurrentIdentity: async () => {
          assertCurrent();
          const observed = await inspector.inspect(baseline);
          return observed.repository.headCommit === operation.actualCommit && gitCommitSourceDigest(observed) === gitCommitSourceDigest(original!);
        },
      });
      if (verification.getVerificationBatch(projectId, checked.batchId).status !== 'passed'
        || checked.results.length !== checks.length || checked.results.some(check => check.status !== 'passed')) fail('task_push_recheck_failed');
      assertCurrent();
    }
    const completed = await deps.completion().complete({ identity, taskId: attempt.taskId, runId,
      verificationBatchId: batch.id, deliveryRecovery: true, assertDeliveryCurrent: assertCurrent,
      observation: { runtime: { result, stopped }, workspaceHeld: true, beforeIdentity: code, afterIdentity: code, testCounts: {} }, failures: {} });
    if (completed.receipt.status !== 'succeeded' || !completed.stopConfirmed) fail('task_push_completion_not_applied');
    deps.session.transactWrite('TaskPush.releaseDispatch', () => dispatch.releaseForAttempt(dispatchIdentity, (deps.nowMs ?? Date.now)()));
    return true;
  }
  return { async recover(projectId: string, runId: string, expectedRevision: number) {
    const key = `${projectId}:${runId}`;
    const pending = inflight.get(key);
    if (pending) return pending;
    const work = recover(projectId, runId, expectedRevision).finally(() => inflight.delete(key));
    inflight.set(key, work);
    return work;
  } };
}
