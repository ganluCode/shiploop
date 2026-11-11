import { createHash } from 'node:crypto';
import { stableStringify } from '../../ports/feature-plan.js';
import { computeFinalizationOperationId } from '../../ports/finalization-completion.js';
import type { WorkspaceRetentionInput } from '../../ports/workspace-retention.js';
import type { WorkspaceOperationCommit } from '../../ports/workspace.js';
import type { WorkspaceInspector } from '../../ports/workspace-inspector.js';
import type { WorkResourceAccess } from '../../ports/work-resources.js';
import type { ArtifactVerifier } from '../../application/artifact-verify.js';
import type { CommandProcessPort } from '../../ports/command-process.js';
import type { SqliteStorageSession } from './session.js';
import { createSqliteAtomicCommandStore } from './atomic-commands.js';
import { createSqliteAttemptAccess } from './attempt-store.js';
import { createSqliteWorkspaceAccess } from './workspace.js';
import { createSqliteDispatchRecovery } from './dispatch-recovery.js';
import { readCurrentWorkspaceWriter } from './workspace-writer.js';
import { createSqliteFeatureCloseoutStopVerifier } from './feature-closeout-stop.js';

/** Explicit retry-final recovery only. Reuses retention receipts, never revives an Attempt. */
export function createTerminalWorkspaceRecovery(options: {
  session: SqliteStorageSession;
  resources: WorkResourceAccess;
  artifacts: Pick<ArtifactVerifier, 'readVerifiedContent'>;
  processes: Pick<CommandProcessPort, 'recoverStop'>;
  inspectorFor(projectId: string): Promise<WorkspaceInspector>;
  retain(input: WorkspaceRetentionInput): Promise<WorkspaceOperationCommit>;
  publishEvidence(projectId: string, operationId: string, evidence: Readonly<Record<string, unknown>>): Promise<string>;
  nowUtcMs?: () => number;
}) {
  const { session } = options, db = session.database;
  const atomic = createSqliteAtomicCommandStore(session);
  const attempts = createSqliteAttemptAccess(session), workspaces = createSqliteWorkspaceAccess(session, { resources: options.resources });
  return async (request: { projectId: string; featureId: string; historicalRunId: string; workKey: string }): Promise<boolean> => {
    const read = () => atomic.transact('TerminalWorkspace.recovery.read', tx => {
      const run = tx.getExecutionRun(request.projectId, request.historicalRunId);
      if (tx.getProject(request.projectId).status !== 'active' || run.featureId !== request.featureId
        || run.workKey !== request.workKey || !['failed', 'cancelled', 'succeeded'].includes(run.status)) return null;
      const workspace = workspaces.readWorkspace(request.projectId, request.featureId);
      if (!workspace || workspace.status !== 'quarantined' || !workspace.gitCommonDir) return null;
      const writer = readCurrentWorkspaceWriter(session, request.projectId, workspace.id);
      if (!writer || writer.run_id !== run.id) return null;
      const attempt = attempts.getAttempt(request.projectId, writer.attempt_id);
      if (attempt.featureId !== request.featureId || attempt.runId !== run.id || attempt.status !== 'succeeded'
        || writer.owner_id !== attempt.owner || writer.host_instance_id !== attempt.hostInstanceId
        || writer.execution_version !== attempt.executionVersion || !attempt.diagnosticRef) return null;
      const plan = tx.getFeaturePlan(request.projectId, request.featureId);
      if (!plan.tasks.length || plan.tasks.some(task => task.status !== 'passed')) return null;
      const unsafe = db.prepare(`SELECT id FROM attempts WHERE project_id=? AND feature_id=?
        AND status IN ('preparing','executing','verifying') UNION ALL
        SELECT l.id FROM workspace_leases l JOIN attempts a ON a.id=l.owner_id
        WHERE a.project_id=? AND a.feature_id=? UNION ALL
        SELECT id FROM workspace_operations WHERE project_id=? AND feature_id=? AND status='pending' UNION ALL
        SELECT id FROM git_operations WHERE project_id=? AND feature_id=? AND status='pending' UNION ALL
        SELECT id FROM run_dispatch_claims WHERE project_id=? AND feature_id=? AND run_id<>? AND state<>'released' LIMIT 1`)
        .get(request.projectId, request.featureId, request.projectId, request.featureId,
          request.projectId, request.featureId, request.projectId, request.featureId,
          request.projectId, request.featureId, run.id);
      if (unsafe) return null;
      const binding = tx.getRepositoryBinding(request.projectId);
      if (binding.id !== workspace.repositoryBindingId || binding.bindingRevision !== workspace.repositoryBindingRevision) return null;
      return { run, workspace, writer, attempt, tasks: plan.tasks, binding };
    });
    const before = read();
    if (!before) return false;
    const frozen = stableStringify(before);
    const assertCurrent = () => { if (stableStringify(read()) !== frozen) throw new Error('terminal_workspace_recovery_changed'); };
    const { workspace, attempt } = before;
    const baseline = { repositoryBindingId: workspace.repositoryBindingId, repositoryBindingRevision: workspace.repositoryBindingRevision,
      repoIdentity: workspace.repoIdentity, canonicalPath: workspace.canonicalPath, gitCommonDir: workspace.gitCommonDir!,
      branch: workspace.branch, baseCommit: workspace.baseCommit };
    const identity = { projectId: request.projectId, attemptId: attempt.id, owner: attempt.owner,
      hostInstanceId: attempt.hostInstanceId, executionVersion: attempt.executionVersion };
    const inputDigest = createHash('sha256').update(frozen).digest('hex');
    const token = { signal: new AbortController().signal };
    const stop = createSqliteFeatureCloseoutStopVerifier({ session,
      key: { projectId: request.projectId, featureId: request.featureId, runId: before.run.id, inputDigest }, token,
      assertLease: assertCurrent, artifacts: options.artifacts, processes: options.processes });
    if (!await stop.verify(options.resources.read(identity))) return false;
    const inspector = await options.inspectorFor(request.projectId);
    const inspection = await inspector.inspect(baseline);
    assertCurrent();
    if (!inspection.complete || inspection.repository.repoIdentity !== workspace.repoIdentity
      || inspection.repository.canonicalPath !== workspace.canonicalPath || inspection.repository.branch !== workspace.branch
      || inspection.repository.headCommit !== workspace.headCommit || inspection.codeDigest !== workspace.codeDigest) return false;
    const operationId = computeFinalizationOperationId(`terminal-workspace:${before.run.id}:${workspace.revision}`);
    const evidenceRef = await options.publishEvidence(request.projectId, operationId, {
      schemaVersion: 1, kind: 'terminal-workspace-recovery', inputDigest, identity, workspaceId: workspace.id,
      workspaceRevision: workspace.revision, stopConfirmed: true, headCommit: inspection.repository.headCommit,
      codeDigest: inspection.codeDigest, priorEvidenceRef: attempt.diagnosticRef,
    });
    const after = await inspector.inspect(baseline);
    assertCurrent();
    if (!after.complete || after.repository.headCommit !== inspection.repository.headCommit || after.codeDigest !== inspection.codeDigest) return false;
    const retained = await options.retain({ identity, runId: before.run.id, taskId: attempt.taskId,
      workspaceId: workspace.id, expectedWorkspaceRevision: workspace.revision, operationId, reason: 'interrupted',
      evidenceRefs: [attempt.diagnosticRef!, evidenceRef] });
    if (retained.workspace.status !== 'retained' || retained.operation.status !== 'succeeded') return false;
    session.transactWrite('TerminalWorkspace.recovery.release', () =>
      createSqliteDispatchRecovery(session).releaseForRun(before.run.id, (options.nowUtcMs ?? Date.now)()));
    return true;
  };
}
