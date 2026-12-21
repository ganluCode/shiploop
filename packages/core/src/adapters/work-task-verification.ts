import { runDeadlineUtcMs } from '../ports/execution-time-limits.js';
import { classifyCheckFailures } from '../application/code-attempt-budget.js';
import { createHash, randomUUID } from 'node:crypto';
import { criterionId, type DesignBinding } from '../application/design-bindings.js';
import { createWorkTaskVerificationConsumer } from '../application/work-task-verification.js';
import { createNodeTaskVerificationExecutor } from '../application/node-task-verification.js';
import type { TaskVerificationCompletionService } from '../application/task-verification-completion.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { localTaskChecks, validateConfirmedTaskVerificationPolicy } from '../ports/task-verification-policy.js';
import { validateRuntimeExecutionResult, validateRuntimeStopEvidence } from '../ports/runtime-execution.js';
import { verificationCodeIdentity } from '../ports/verification-aggregate.js';
import { isPlanningAttemptSnapshot } from '../ports/attempt-store.js';
import { StorageError } from '../ports/errors.js';
import { PublicError } from '../ports/commands.js';
import { GitCommitProcessError } from '../ports/controlled-git-commit.js';
import { WorkspaceInspectionError } from '../ports/workspace-inspector.js';
import { createSqliteAttemptAccess } from './sqlite/attempt-store.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import type { AttemptRecord } from '../ports/attempt-store.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import type { assembleFeatureCloseout } from './feature-closeout.js';
import { debugEvent } from '../application/execution-debug.js';
import { isWorkEvidenceRecordingError } from '../application/work-evidence-recorder.js';

type Dependencies = Parameters<typeof assembleFeatureCloseout>[0];

/** Persist bounded reason codes, never arbitrary process output or exception text. */
export function taskVerificationFailureReason(error: unknown): string {
  if (isWorkEvidenceRecordingError(error)) return 'recording_failed';
  if (error instanceof StorageError && error.details?.reason === 'auto_push_failed_or_unknown') {
    const { stage, causeReason } = error.details;
    if (typeof stage === 'string' && ['remote_before', 'push', 'remote_after'].includes(stage)
      && typeof causeReason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(causeReason)) {
      return `auto_push_${stage}_${causeReason}`;
    }
  }
  if ((error instanceof StorageError || error instanceof PublicError)
    && typeof error.details?.reason === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(error.details.reason)) return error.details.reason;
  if (error instanceof GitCommitProcessError && /^[a-z][a-z0-9_]{0,100}$/.test(error.reason)) return `task_commit_${error.reason}`;
  if (error instanceof WorkspaceInspectionError) return `workspace_inspection_${error.reason}`;
  return 'verification_infrastructure_error';
}

/** Keep stopped verification evidence and occupancy; publish the abnormal pause atomically. */
export function recordTaskVerificationFailure(session: SqliteStorageSession, attempt: AttemptRecord,
  error: unknown, timestamp: number): void {
  const reason = taskVerificationFailureReason(error);
  debugEvent('verification.failure', { projectId: attempt.projectId, runId: attempt.runId, taskId: attempt.taskId,
    attemptId: attempt.id, reason, executionVersion: attempt.executionVersion, gate: 'task-verified' }, 'error', error);
  createSqliteAtomicCommandStore(session).transact('TaskVerification.pause', tx => {
    const current = createSqliteAttemptAccess(session).getAttempt(attempt.projectId, attempt.id);
    const run = tx.getExecutionRun(attempt.projectId, attempt.runId);
    const batch = tx.getExecutionBatch(attempt.projectId, run.batchId);
    if (current.status !== 'verifying' || current.executionVersion !== attempt.executionVersion
      || current.owner !== attempt.owner || current.hostInstanceId !== attempt.hostInstanceId
      || run.pauseRequestedAtUtcMs !== null || batch.pauseRequestedAtUtcMs !== null
      || !['queued', 'running'].includes(batch.status)
      || !['queued', 'running', 'paused'].includes(run.status)
      || (run.status === 'paused' && run.reason !== 'verification_not_assembled')) return;
    const changed = session.database.prepare(`UPDATE runs SET status='paused',reason=?,revision=revision+1,updated_at=?
      WHERE project_id=? AND id=? AND revision=?`).run(reason, timestamp, attempt.projectId, attempt.runId, run.revision);
    if (changed.changes !== 1) throw new StorageError('conflict', 'TaskVerification.pause', 'Run pause CAS failed');
    tx.appendExecutionEvent({ projectId: attempt.projectId, eventType: 'execution.run.paused',
      aggregateType: 'run', aggregateId: attempt.runId, aggregateRevision: run.revision + 1, payload: { paused: true } });
  });
}

export function selectFrozenTaskChecks(copy: unknown, taskId?: string, featureId?: string) {
  const policy = validateConfirmedTaskVerificationPolicy(copy ?? {}, { operation: 'WorkTaskVerification.policy' });
  const checks = localTaskChecks(policy, taskId, featureId);
  if (!checks.length || !checks.some(check => check.required)) {
    throw new StorageError('conflict', 'WorkTaskVerification.policy', 'Confirmed local Task checks are required',
      { details: { reason: 'task_check_policy_missing' } });
  }
  return checks;
}

/** Consume only frozen policy and independently stopped Runtime evidence. */
export function assembleWorkTaskVerification(options: Dependencies & {
  completion(): TaskVerificationCompletionService;
}) {
  const { session } = options;
  const attempts = createSqliteAttemptAccess(session);
  const verification = createSqliteVerificationStore(session);
  const atomic = createSqliteAtomicCommandStore(session);
  const verifier = createArtifactVerifier({ artifacts: options.artifacts, files: options.files,
    limits: { maxReadBytes: 4_000_000 } });
  const cwdReader = createBaselineWorkspaceReader();
  const now = options.nowUtcMs ?? Date.now;
  const fail = (reason: string): never => {
    throw new StorageError('conflict', 'WorkTaskVerification.execute', 'Task verification blocked', { details: { reason } });
  };
  const shutdown = new AbortController();
  const consumer = createWorkTaskVerificationConsumer({ read: (p, a) => attempts.getAttempt(p, a),
    async execute(attempt) {
      if (isPlanningAttemptSnapshot(attempt.inputSnapshot)) return;
      // Restart recovery must re-establish ownership before this consumer runs.
      if (attempt.owner !== options.ownerId || attempt.hostInstanceId !== options.hostInstanceId) fail('verification_owner_recovery_required');
      const projectId = attempt.projectId;
      const view = atomic.transact('TaskVerification.authorize', tx => {
        const run = tx.getExecutionRun(projectId, attempt.runId);
        const batch = tx.getExecutionBatch(projectId, run.batchId);
        // Pause fences new claims; the current Attempt still verifies and commits.
        if (!['queued', 'running', 'pausing', 'paused'].includes(run.status)
          || (run.status === 'paused' && run.reason !== 'verification_not_assembled')
          || !['queued', 'running', 'pausing'].includes(batch.status)) fail('verification_control_blocked');
        return { run, batch };
      });
      const deadline = Math.min(view.batch.deadlineAtUtcMs, runDeadlineUtcMs(view.run, now()));
      if (deadline <= now()) fail('verification_parent_deadline');
      const body = await verifier.readVerifiedContent(projectId, attempt.inputSnapshot.group.snapshot.artifactId);
      const snapshot = JSON.parse(Buffer.from(body.content).toString('utf8'));
      if (snapshot.projectId !== projectId || snapshot.taskId !== attempt.taskId) fail('verification_snapshot_identity');
      const checks = selectFrozenTaskChecks(snapshot.checkPolicy?.copy, attempt.taskId, attempt.featureId);
      const criteria: string[] = snapshot.task?.acceptance?.criteria ?? [];
      const constraints = criteria.filter(item => item.startsWith('[design:'));
      const designFailures: number[] = [];
      const designTestIds: string[] = [], missingReads: number[] = [], missingReviews: number[] = [];
      if (constraints.length) {
        const ref = attempt.inputSnapshot.requiredInputs.find(item => item.locator.startsWith('managed-documents/contexts/'));
        if (!ref) return fail('design_snapshot_missing');
        const context = await verifier.readVerifiedContent(projectId, ref.artifactId);
        const data = JSON.parse(Buffer.from(context.content).toString('utf8'));
        if (context.contentHash !== ref.contentHash || data.featureId !== attempt.featureId
          || data.source !== 'managed-project-documents') return fail('design_snapshot_identity');
        const evidence = session.database.prepare(`SELECT 1 FROM session_messages WHERE project_id=? AND run_id=?
          AND attempt_id=? AND session_id=? AND invocation_id=? AND source='live' AND kind='message'
          AND json_extract(source_refs,'$[1]') IN (?,?) LIMIT 1`);
        const reviews = session.database.prepare(`SELECT json_extract(source_refs,'$[1]') AS review FROM session_messages
          WHERE project_id=? AND run_id=? AND attempt_id=? AND session_id=? AND invocation_id=? AND source='live'
          AND kind='message' AND json_extract(source_refs,'$[1]') LIKE 'review:%' ORDER BY sequence`)
          .all(projectId, attempt.runId, attempt.id, attempt.sessionId, attempt.invocationId) as { review: string }[];
        const seen = new Set<string>();
        for (const [index, item] of constraints.entries()) {
          const doc = data.documents.find((d: { path: string }) => item.startsWith('[design:' + d.path + '] '));
          if (!doc) return fail('design_document_unbound');
          const key = 'document:' + createHash('sha256').update(doc.path).digest('hex') + ':' + doc.sha256;
          if (data.designBindings) {
            const binding = data.designBindings.find((entry: DesignBinding) => entry.taskId === attempt.taskId
              && entry.criterion === item && entry.documentHash === doc.sha256 && entry.path === doc.path
              && entry.criterionId === criterionId(item));
            if (!binding?.checkKeys.some((id: string) => checks.some(check => check.required && check.checkKey === id)))
              return fail('design_binding_changed');
            designTestIds.push(binding.criterionId);
          }
          if (!evidence.get(projectId, attempt.runId, attempt.id, attempt.sessionId, attempt.invocationId,
            key, key.replace('document:', 'delivered:'))) missingReads.push(index + 1);
          const prefix = 'review:' + createHash('sha256').update(item).digest('hex') + ':';
          const matches = reviews.filter(row => row.review.startsWith(prefix));
          const proof = matches.length === 1 ? matches[0]!.review.slice(prefix.length) : '';
          if (!proof || proof === 'missing') missingReviews.push(index + 1);
          if (missingReads.includes(index + 1) || !/^pass:[a-f0-9]{64}$/.test(proof) || seen.has(proof))
            designFailures.push(index + 1);
          seen.add(proof);
        }
      }
      debugEvent('verification.selected', { projectId, runId: attempt.runId, taskId: attempt.taskId, attemptId: attempt.id,
        checks, policyDigest: snapshot.checkPolicy.digest });
      if (!attempt.diagnosticRef) fail('runtime_evidence_missing');
      const evidence = await verifier.readVerifiedContent(projectId, attempt.diagnosticRef!);
      const settled = JSON.parse(Buffer.from(evidence.content).toString('utf8'));
      if (settled.kind !== 'runtime-settlement' || settled.identity?.attemptId !== attempt.id
        || settled.identity?.sessionId !== attempt.sessionId || settled.identity?.invocationId !== attempt.invocationId
        || settled.execution?.failure !== null || settled.recording?.complete !== true) fail('runtime_evidence_invalid');
      const result = validateRuntimeExecutionResult(settled.execution.result);
      const stopped = validateRuntimeStopEvidence(settled.stop.evidence);
      if (result.terminal !== 'completed' || !stopped.confirmed) fail('runtime_not_stopped');
      const workspace = session.database.prepare<[string, string], {
        repository_binding_id: string; repository_binding_revision: number; repo_identity: string;
        canonical_path: string; git_common_dir: string; branch: string; base_commit: string;
      }>('SELECT * FROM managed_workspaces WHERE project_id=? AND feature_id=?').get(projectId, attempt.featureId);
      if (!workspace) fail('verification_workspace_missing');
      const baseline = { repositoryBindingId: workspace!.repository_binding_id,
        repositoryBindingRevision: workspace!.repository_binding_revision, repoIdentity: workspace!.repo_identity,
        canonicalPath: workspace!.canonical_path, gitCommonDir: workspace!.git_common_dir,
        branch: workspace!.branch, baseCommit: workspace!.base_commit };
      const inspector = await options.inspectorFor(projectId);
      const before = verificationCodeIdentity(await inspector.inspect(baseline), { executionDigest: snapshot.checkPolicy.digest });
      const assertCurrent = () => {
        shutdown.signal.throwIfAborted();
        const current = attempts.getAttempt(projectId, attempt.id);
        if (current.status !== 'verifying' || current.executionVersion !== attempt.executionVersion
        || current.hostInstanceId !== options.hostInstanceId) fail('verification_attempt_changed');
        atomic.transact('TaskVerification.control', tx => {
          const run = tx.getExecutionRun(projectId, attempt.runId);
          const batch = tx.getExecutionBatch(projectId, run.batchId);
          // Pause fences new claims; the current Attempt still verifies and commits.
          if (!['queued', 'running', 'pausing', 'paused'].includes(run.status)
            || (run.status === 'paused' && run.reason !== 'verification_not_assembled')
            || !['queued', 'running', 'pausing'].includes(batch.status)) fail('verification_control_blocked');
        });
      };
      const executor = createNodeTaskVerificationExecutor({ atomic, verification, processes: options.processes, reportTargets: 'check',
        artifacts: options.artifacts, files: options.files, stopControl: options.stopControl,
        confirmProcessIdentity: async process => { assertCurrent(); await options.confirmProcessIdentity(projectId, process); },
        resolveCwd: async ref => {
          assertCurrent();
          const cwd = await cwdReader.resolveContainedCwd(baseline.canonicalPath, ref);
          if (cwd.status !== 'inside') return fail('verification_cwd_unavailable');
          return cwd.canonicalPath;
        },
        resolveEnvironment: ref => { if (ref !== null) fail('verification_environment_unavailable'); return {}; },
      });
      const checked = await executor.start({ projectId, featureId: attempt.featureId, runId: attempt.runId, signal: shutdown.signal,
        taskId: attempt.taskId, attemptId: attempt.id, executionVersion: attempt.executionVersion,
        batchId: randomUUID(), operation: 'TaskVerification.local', evidenceOperationId: randomUUID(), codeDigest: before.codeDigest,
        policyDigest: snapshot.checkPolicy.digest, environmentSummary: { runner: 'node', nodeVersion: process.version, platform: process.platform,
          ...(constraints.length ? { designFailures, designCriteriaCount: constraints.length, designTestIds, missingReads, missingReviews } : {}) }, deadlineUtcMs: deadline,
        plan: { status: 'ready', selectedChecks: checks }, targets: checks.map(check => check.checkKey),
        assertCurrentIdentity: async () => { assertCurrent();
          return verificationCodeIdentity(await inspector.inspect(baseline)).codeDigest === before.codeDigest; },
      });
      const after = verificationCodeIdentity(await inspector.inspect(baseline), { executionDigest: snapshot.checkPolicy.digest });
      assertCurrent();
      await options.completion().complete({ identity: { projectId, attemptId: attempt.id, owner: attempt.owner,
        hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion },
        taskId: attempt.taskId, runId: attempt.runId, verificationBatchId: checked.batchId,
        observation: { runtime: { result, stopped }, workspaceHeld: true, beforeIdentity: before, afterIdentity: after,
          testCounts: Object.fromEntries(checked.results.filter(check => check.testCount !== null).map(check => [check.checkKey, check.testCount!])) },
        failures: classifyCheckFailures(checked.results),
      });
    },
  });
  return { execute: consumer.execute, async close() { shutdown.abort(); await consumer.close(); } };
}
