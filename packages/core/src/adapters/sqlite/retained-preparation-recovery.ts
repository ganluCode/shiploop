import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createCompletedReceipt } from '../../ports/commands.js';
import { createResultRef } from '../../ports/command-receipts.js';
import { StorageError } from '../../ports/errors.js';
import { stableStringify } from '../../ports/feature-plan.js';
import { validateWorkspaceBaseline } from '../../ports/workspace.js';
import { validateWorkProcessIdentity } from '../../ports/work-resources.js';
import type { CommandProcessIdentity, CommandProcessStop } from '../../ports/command-process.js';
import type { GitPublicMetadataLock } from '../../ports/git-public-metadata-lock.js';
import type { WorkResourceAccess } from '../../ports/work-resources.js';
import type { PreparationDirectoryIdentity, PreparationWorkspaceAuthority } from '../../ports/workspace-preparation.js';
import type { WorkspaceBaseline } from '../../ports/workspace.js';
import type { WorkspaceInspector } from '../../ports/workspace-inspector.js';
import { runtimeStartReservationKey } from '../../application/runtime-start-reservation.js';
import { createSqliteWorkspaceAccess } from './workspace.js';
import { createSqliteAttemptAccess } from './attempt-store.js';
import { createSqliteStateAccess, transactSqliteConsistentRead } from './state-store.js';
import { createSqliteAttemptLifecycleStore } from './attempt-lifecycle-store.js';
import { createSqliteAtomicCommandStore } from './atomic-commands.js';
import { createSqliteDispatchRecovery } from './dispatch-recovery.js';
import { readCurrentWorkspaceWriter } from './workspace-writer.js';
import type { SqliteStorageSession } from './session.js';

/** Startup-only settlement of a terminal preflight failure after owned creation.
 * Reobserve the exact target and every stopped Git identity; preserve terminal
 * history and the original pause. This grants no execution or cleanup authority. */
export async function recoverCreatedWorkspacePreparations(session: SqliteStorageSession,
  options: Parameters<typeof recoverRetainedWorkspacePreparations>[1]): Promise<void> {
  const db = session.database, now = options.nowUtcMs ?? Date.now;
  const access = createSqliteWorkspaceAccess(session, options), attempts = createSqliteAttemptAccess(session);
  const state = createSqliteStateAccess(session), atomic = createSqliteAtomicCommandStore(session);
  const rows = db.prepare("SELECT id,project_id FROM workspace_operations WHERE kind='prepare' AND status='blocked' ORDER BY id LIMIT 129")
    .all() as { id: string; project_id: string }[];
  if (rows.length > 128) throw new Error('created_preparation_recovery_limit');
  for (const row of rows) {
    let lease: Awaited<ReturnType<GitPublicMetadataLock['acquire']>> | undefined;
    try {
      const read = () => {
        const op = access.readOperation(row.project_id, row.id);
        if (!op || op.status !== 'blocked' || op.executionStage !== 'preflight') return null;
        const ws = access.readWorkspace(row.project_id, op.featureId), attempt = attempts.getAttempt(row.project_id, op.identity.attemptId);
        const binding = state.getRepositoryBinding(row.project_id), baseline = validateWorkspaceBaseline(op.inputSnapshot.baseline);
        const task = db.prepare('SELECT status,execution_version FROM tasks WHERE project_id=? AND id=?').get(row.project_id, attempt.taskId) as { status: string; execution_version: number };
        const run = db.prepare('SELECT status,reason,revision FROM runs WHERE project_id=? AND id=?').get(row.project_id, op.runId) as {status:string;reason:string;revision:number};
        if (!ws || ws.id !== op.workspaceId || ws.status !== 'quarantined' || ws.headCommit !== null || ws.codeDigest !== null
          || attempt.status !== 'failed' || attempt.errorKind !== 'workspace' || attempt.executionStage !== 'preflight'
          || attempt.invocationId !== null || attempt.sessionId !== null || attempt.startedAtUtcMs !== null || attempt.endedAtUtcMs === null
          || task.status !== 'failed' || task.execution_version !== attempt.executionVersion
          || attempt.owner !== op.identity.owner || attempt.hostInstanceId !== op.identity.hostInstanceId
          || attempt.executionVersion !== op.identity.executionVersion || attempt.runId !== op.runId || attempt.featureId !== op.featureId
          || run.status !== 'paused' || !['claim_rejected','preparation_failed'].includes(run.reason)
          || baseline.repositoryBindingId !== binding.id || baseline.repositoryBindingRevision !== binding.bindingRevision
          || baseline.repoIdentity !== binding.repoIdentity || baseline.gitCommonDir !== binding.gitCommonDir
          || ws.repositoryBindingId !== binding.id || ws.repositoryBindingRevision !== binding.bindingRevision
          || ws.repoIdentity !== baseline.repoIdentity || ws.gitCommonDir !== baseline.gitCommonDir
          || ws.canonicalPath !== baseline.canonicalPath || ws.branch !== baseline.branch || ws.baseCommit !== baseline.baseCommit
          || db.prepare('SELECT 1 FROM sessions WHERE attempt_id=? LIMIT 1').get(attempt.id)
          || db.prepare('SELECT 1 FROM runtime_start_reservations WHERE project_id=? AND run_id=? LIMIT 1').get(row.project_id, op.runId)
          || db.prepare('SELECT 1 FROM git_operations WHERE project_id=? AND run_id=? LIMIT 1').get(row.project_id, op.runId)
          || db.prepare("SELECT 1 FROM workspace_operations WHERE workspace_id=? AND status='pending' LIMIT 1").get(ws.id)) return null;
        const writer = readCurrentWorkspaceWriter(session, row.project_id, ws.id);
        if (!writer || writer.attempt_id !== attempt.id || writer.execution_version !== attempt.executionVersion
          || writer.owner_id !== attempt.owner || writer.host_instance_id !== attempt.hostInstanceId || writer.run_id !== op.runId) return null;
        const resources = options.resources.read(op.identity);
        if (resources.leases.length !== 3 || resources.leases.some(l => l.state !== 'quarantined' || l.processIdentity !== null)) return null;
        if (db.prepare(`SELECT 1 FROM attempts a WHERE a.project_id=? AND a.id<>? AND a.id IN
          (SELECT attempt_id FROM workspace_operations WHERE workspace_id=?) AND
          (a.status NOT IN ('failed','cancelled','interrupted','succeeded') OR a.ended_at IS NULL
            OR EXISTS (SELECT 1 FROM workspace_leases l WHERE l.owner_id=a.id)
            OR EXISTS (SELECT 1 FROM sessions s WHERE s.attempt_id=a.id AND s.status<>'stopped')) LIMIT 1`)
          .get(row.project_id, attempt.id, ws.id)) return null;
        const checkpoints = db.prepare(`SELECT principal_id,command_id,status,result_json FROM command_receipts
          WHERE project_id=? AND scope_kind='project' AND json_extract(result_json,'$.workspaceId')=?
          AND principal_id IN ('core-workspace-directory','core-workspace-process','core-workspace-stop','core-workspace-integration-intent','core-workspace-head')
          ORDER BY principal_id,command_id LIMIT 1025`).all(row.project_id, ws.id) as {principal_id:string;command_id:string;status:string;result_json:string}[];
        if (checkpoints.length > 1024 || checkpoints.some(c => ['core-workspace-integration-intent','core-workspace-head'].includes(c.principal_id))) return null;
        const directory = checkpoints.find(c => c.principal_id === 'core-workspace-directory' && c.command_id === ws.preparationOperationId);
        if (!directory || directory.status !== 'completed' || JSON.parse(directory.result_json).workspaceOperationId !== op.id) return null;
        const expected = JSON.parse(directory.result_json).value as PreparationDirectoryIdentity, processes: CommandProcessIdentity[] = [];
        for (const c of checkpoints.filter(c => c.principal_id === 'core-workspace-process')) {
          const stop = checkpoints.find(s => s.principal_id === 'core-workspace-stop' && s.command_id === c.command_id);
          if (c.status !== 'completed' || !stop || stop.status !== 'completed'
            || !isDeepStrictEqual(JSON.parse(c.result_json).value, JSON.parse(stop.result_json).value)) return null;
          const identity = validateWorkProcessIdentity(JSON.parse(c.result_json).value);
          if (identity.launchId !== c.command_id) return null;
          processes.push(identity);
        }
        if (processes.length === 0) return null;
        return {op, ws, attempt, binding, baseline, task, run, resources, writer, checkpoints, expected, processes};
      };
      const before = transactSqliteConsistentRead(session, 'Workspace.prepare.createdRecovery.read', read);
      if (!before) continue;
      if ((await options.workspaceAuthority.verifyPreparation(before.binding, before.op.featureId)).canonicalPath !== before.ws.canonicalPath
        || !await options.verifyDirectory(before.baseline, before.expected)) continue;
      let stopped = true;
      for (const process of before.processes) if (!(await options.observeStopped(process)).confirmed) stopped = false;
      if (!stopped) continue;
      lease = await options.gitLock.acquire({ repoIdentity: before.binding.repoIdentity, gitCommonDir: before.baseline.gitCommonDir,
        workspacePath: before.binding.canonicalPath, operationId: randomUUID() });
      const inspector = await options.inspectorFor(row.project_id), first = await inspector.inspect(before.baseline);
      if (first.repository.headCommit !== before.baseline.baseCommit || first.statusPorcelainBase64 !== ''
        || first.contents.untracked.length || first.contents.ignored.length) continue;
      const fingerprint = stableStringify(before), timestamp = now();
      const evidenceRef = await options.publishEvidence(row.project_id, randomUUID(), {
        schemaVersion: 1, kind: 'created-preparation-stopped', operationId: before.op.id,
        workspaceId: before.ws.id, identity: before.op.identity, runtimeStarted: false,
        stoppedProcesses: before.processes, inspection: first,
        fingerprint: createHash('sha256').update(fingerprint).digest('hex'),
      });
      const second = await inspector.inspect(before.baseline);
      if (second.repository.headCommit !== first.repository.headCommit || second.codeDigest !== first.codeDigest
        || second.ignoredDigest !== first.ignoredDigest || second.statusPorcelainBase64 !== first.statusPorcelainBase64
        || !isDeepStrictEqual(second.contents, first.contents) || !await options.verifyDirectory(before.baseline, before.expected)) continue;
      for (const process of before.processes) if (!(await options.observeStopped(process)).confirmed) stopped = false;
      if (!stopped) continue;
      lease.assertCurrent?.();
      atomic.transact('Workspace.prepare.recoverCreated', tx => {
        if (stableStringify(read()) !== fingerprint) throw new StorageError('conflict', 'Workspace.prepare.recovery', 'preparation_changed');
        tx.getArtifactInputRef(row.project_id, evidenceRef);
        const changed = db.prepare(`UPDATE managed_workspaces SET status='retained',head_commit=?,code_digest=?,revision=revision+1,updated_at=?
          WHERE project_id=? AND id=? AND revision=? AND status='quarantined'`).run(first.repository.headCommit, first.codeDigest, timestamp,
          row.project_id, before.ws.id, before.ws.revision);
        if (changed.changes !== 1) throw new StorageError('conflict', 'Workspace.prepare.recovery', 'workspace_changed');
        options.resources.releaseUnstartedInTransaction(before.op.identity);
        createSqliteDispatchRecovery(session, options).releaseForAttempt({ id: before.attempt.id,
          project_id: row.project_id, feature_id: before.op.featureId, run_id: before.op.runId,
          owner_id: before.attempt.owner, host_instance_id: before.attempt.hostInstanceId, execution_version: before.attempt.executionVersion }, timestamp);
        tx.saveReceipt(createCompletedReceipt({ principalId: 'core-workspace-created-recovery', commandId: row.id,
          operation: 'execution.resume', scope: { kind: 'project', projectId: row.project_id },
          requestDigest: createHash('sha256').update(fingerprint).digest('hex'), issuedAt: new Date(timestamp).toISOString(),
          completedAt: new Date(timestamp).toISOString(), resultRef: createResultRef(randomBytes(32)),
          result: {workspaceOperationId: row.id, workspaceId: before.ws.id, runtimeStarted: false, evidenceRef} }));
      });
    } catch { /* Missing stop, ownership, clean proof or CAS keeps the original quarantine. */ }
    finally { await lease?.release(); }
  }
}

/** Exclusive Host startup only, before fencing. Recover only reuse admission which
 * never authorized a Runtime or a Git write. Partial/integrating preparations keep
 * their pending intents and quarantine. This never resumes a Run or passes a Task. */
export async function recoverRetainedWorkspacePreparations(session: SqliteStorageSession, options: {
  readonly resources: WorkResourceAccess;
  readonly workspaceAuthority: PreparationWorkspaceAuthority;
  readonly gitLock: GitPublicMetadataLock;
  readonly inspectorFor: (projectId: string) => Promise<WorkspaceInspector>;
  readonly observeStopped: (identity: CommandProcessIdentity) => Promise<CommandProcessStop>;
  readonly verifyDirectory: (baseline: WorkspaceBaseline, expected: PreparationDirectoryIdentity) => Promise<boolean>;
  readonly publishEvidence: (projectId: string, operationId: string, evidence: Readonly<Record<string, unknown>>) => Promise<string>;
  readonly nowUtcMs?: () => number;
}): Promise<void> {
  const db = session.database, now = options.nowUtcMs ?? Date.now;
  const access = createSqliteWorkspaceAccess(session, { ...options, allowRetainedPreparationFailure: true });
  const attempts = createSqliteAttemptAccess(session), state = createSqliteStateAccess(session);
  const atomic = createSqliteAtomicCommandStore(session), lifecycle = createSqliteAttemptLifecycleStore(session, options);
  const rows = db.prepare("SELECT id,project_id FROM workspace_operations WHERE kind='prepare' AND status='pending' ORDER BY id LIMIT 129")
    .all() as { id: string; project_id: string }[];
  if (rows.length > 128) throw new Error('retained_preparation_recovery_limit');
  for (const row of rows) {
    const read = () => {
      const op = access.readOperation(row.project_id, row.id);
      if (!op || op.status !== 'pending' || op.executionStage !== 'preflight') return null;
      const ws = access.readWorkspace(row.project_id, op.featureId), attempt = attempts.getAttempt(row.project_id, op.identity.attemptId);
      const binding = state.getRepositoryBinding(row.project_id), baseline = validateWorkspaceBaseline(op.inputSnapshot.baseline);
      const resources = options.resources.read(op.identity);
      const task = db.prepare('SELECT status,execution_version FROM tasks WHERE project_id=? AND id=?')
        .get(row.project_id, attempt.taskId) as { status: string; execution_version: number };
      if (!ws || ws.id !== op.workspaceId || !['ready','retained','quarantined'].includes(ws.status)
        || ws.headCommit === null || ws.codeDigest === null || op.id === ws.preparationOperationId
        || attempt.status !== 'preparing' || attempt.executionStage !== 'preflight'
        || attempt.invocationId !== null || attempt.sessionId !== null || attempt.startedAtUtcMs !== null
        || task.status !== 'running' || task.execution_version !== attempt.executionVersion
        || attempt.owner !== op.identity.owner || attempt.hostInstanceId !== op.identity.hostInstanceId
        || attempt.executionVersion !== op.identity.executionVersion || attempt.runId !== op.runId || attempt.featureId !== op.featureId
        || resources.leases.length !== 3 || resources.leases.some(l => l.processIdentity !== null)
        || baseline.repositoryBindingId !== binding.id || baseline.repositoryBindingRevision !== binding.bindingRevision
        || baseline.repoIdentity !== binding.repoIdentity || baseline.gitCommonDir !== binding.gitCommonDir
        || ws.repositoryBindingId !== binding.id || ws.repositoryBindingRevision !== binding.bindingRevision
        || ws.repoIdentity !== binding.repoIdentity || ws.gitCommonDir !== binding.gitCommonDir
        || baseline.canonicalPath !== ws.canonicalPath || baseline.branch !== ws.branch || baseline.baseCommit !== ws.baseCommit
        || db.prepare('SELECT 1 FROM sessions WHERE attempt_id=? LIMIT 1').get(attempt.id)
        || db.prepare('SELECT 1 FROM runtime_start_reservations WHERE project_id=? AND start_key IN (?,?) LIMIT 1')
          .get(row.project_id, runtimeStartReservationKey(attempt.id, attempt.executionVersion), attempt.id)
        || db.prepare('SELECT 1 FROM git_operations WHERE project_id=? AND attempt_id=? LIMIT 1').get(row.project_id, attempt.id)
        || db.prepare("SELECT 1 FROM workspace_operations WHERE workspace_id=? AND id<>? AND status='pending' LIMIT 1").get(ws.id, op.id)
        || db.prepare(`SELECT 1 FROM command_receipts WHERE project_id=? AND
          principal_id IN ('core-workspace-process','core-workspace-integration-intent','core-workspace-head')
          AND json_extract(result_json,'$.workspaceOperationId')=? LIMIT 1`).get(row.project_id, op.id)) return null;
      const writer = readCurrentWorkspaceWriter(session, row.project_id, ws.id);
      if (!writer || writer.attempt_id !== attempt.id || writer.execution_version !== attempt.executionVersion
        || writer.owner_id !== attempt.owner || writer.host_instance_id !== attempt.hostInstanceId) return null;
      // Current preparation has no write intent. All earlier workspace writers must
      // already have durable terminal/stop settlement; no lease-expiry inference.
      if (db.prepare(`SELECT 1 FROM attempts a WHERE a.project_id=? AND a.id<>? AND a.id IN
        (SELECT attempt_id FROM workspace_operations WHERE workspace_id=?) AND
        (a.status NOT IN ('failed','cancelled','interrupted','succeeded') OR a.ended_at IS NULL
          OR EXISTS(SELECT 1 FROM workspace_leases l WHERE l.owner_id=a.id)
          OR EXISTS(SELECT 1 FROM sessions s WHERE s.attempt_id=a.id AND s.status<>'stopped')
          OR EXISTS(SELECT 1 FROM git_operations g WHERE g.attempt_id=a.id AND g.status IN ('pending','unknown'))) LIMIT 1`)
        .get(row.project_id, attempt.id, ws.id)) return null;
      const checkpoints = db.prepare(`SELECT principal_id,command_id,status,scope_kind,result_json FROM command_receipts
        WHERE project_id=? AND json_extract(result_json,'$.workspaceId')=?
          AND principal_id IN ('core-workspace-directory','core-workspace-process','core-workspace-stop')
        ORDER BY principal_id,command_id LIMIT 1025`).all(row.project_id, ws.id) as
        { principal_id: string; command_id: string; status: string; scope_kind: string; result_json: string }[];
      if (checkpoints.length > 1024 || checkpoints.some(c => c.scope_kind !== 'project')) return null;
      const directory = checkpoints.find(c => c.principal_id === 'core-workspace-directory' && c.command_id === ws.preparationOperationId);
      if (!directory || directory.status !== 'completed') return null;
      const expected = JSON.parse(directory.result_json).value as PreparationDirectoryIdentity;
      const processes: CommandProcessIdentity[] = [];
      for (const c of checkpoints.filter(c => c.principal_id === 'core-workspace-process')) {
        const stop = checkpoints.find(s => s.principal_id === 'core-workspace-stop' && s.command_id === c.command_id);
        if (c.status !== 'completed' || !stop || stop.status !== 'completed'
          || !isDeepStrictEqual(JSON.parse(c.result_json).value, JSON.parse(stop.result_json).value)) return null;
        const identity = validateWorkProcessIdentity(JSON.parse(c.result_json).value);
        if (identity.launchId !== c.command_id) return null;
        processes.push(identity);
      }
      return { op, ws, attempt, task, binding, baseline, resources, checkpoints, processes, expected, writer };
    };
    const before = transactSqliteConsistentRead(session, 'Workspace.prepare.retainedRecovery.read', read);
    if (!before) continue;
    let lease: Awaited<ReturnType<GitPublicMetadataLock['acquire']>> | undefined;
    try {
      if ((await options.workspaceAuthority.verifyPreparation(before.binding, before.op.featureId)).canonicalPath !== before.ws.canonicalPath) continue;
      if (!await options.verifyDirectory(before.baseline, before.expected)) continue;
      let stopped = true;
      for (const process of before.processes) if (!(await options.observeStopped(process)).confirmed) stopped = false;
      if (!stopped) continue;
      lease = await options.gitLock.acquire({ repoIdentity: before.binding.repoIdentity, gitCommonDir: before.baseline.gitCommonDir,
        workspacePath: before.binding.canonicalPath, operationId: before.op.id });
      const inspector = await options.inspectorFor(row.project_id), first = await inspector.inspect(before.baseline);
      if (first.repository.headCommit !== before.ws.headCommit) continue;
      const fingerprint = stableStringify(before), timestamp = now();
      const evidenceRef = await options.publishEvidence(row.project_id, randomUUID(), {
        schemaVersion: 1, kind: 'retained-preparation-never-started', operationId: before.op.id,
        workspaceId: before.ws.id, identity: before.op.identity, runtimeStarted: false, gitWriteStarted: false,
        stoppedProcesses: before.processes, headCommit: first.repository.headCommit, codeDigest: first.codeDigest,
        ignoredDigest: first.ignoredDigest, fingerprint: createHash('sha256').update(fingerprint).digest('hex'),
      });
      const second = await inspector.inspect(before.baseline);
      if (second.repository.headCommit !== first.repository.headCommit || second.codeDigest !== first.codeDigest
        || second.ignoredDigest !== first.ignoredDigest || second.refsDigest !== first.refsDigest
        || second.statusPorcelainBase64 !== first.statusPorcelainBase64
        || !isDeepStrictEqual(second.contents, first.contents)
        || !await options.verifyDirectory(before.baseline, before.expected)) continue;
      for (const process of before.processes) if (!(await options.observeStopped(process)).confirmed) stopped = false;
      if (!stopped) continue;
      lease.assertCurrent?.();
      atomic.transact('Workspace.prepare.recoverRetained', tx => {
        if (stableStringify(read()) !== fingerprint) throw new StorageError('conflict', 'Workspace.prepare.recovery', 'preparation_changed');
        tx.getArtifactInputRef(row.project_id, evidenceRef);
        const receipt = createCompletedReceipt({ principalId: 'core-workspace-recovery', commandId: row.id,
          operation: 'execution.start', scope: { kind: 'project', projectId: row.project_id },
          requestDigest: createHash('sha256').update(fingerprint).digest('hex'), issuedAt: new Date(timestamp).toISOString(),
          completedAt: new Date(timestamp).toISOString(), resultRef: createResultRef(randomBytes(32)),
          result: { workspaceOperationId: row.id, workspaceId: before.ws.id, prepared: false,
            reason: 'retained_preparation_never_started', evidenceRef } });
        access.finishInTransaction({ operationId: row.id, identity: before.op.identity,
          expectedRevision: before.op.revision, expectedWorkspaceRevision: before.ws.revision,
          status: 'failed', workspaceStatus: 'retained', headCommit: first.repository.headCommit, codeDigest: first.codeDigest,
          result: { startedAtUtcMs: timestamp, endedAtUtcMs: timestamp, durationMs: 0,
            exitCode: null, signal: null, evidenceRefs: [evidenceRef], errorRef: evidenceRef }, receipt });
        const applied = lifecycle.applyPreparationFailureInTransaction(tx, { ...before.op.identity,
          runId: before.attempt.runId, taskId: before.attempt.taskId, notificationId: `retained-recovery-${row.id}`,
          kind: 'preparation_failed', errorKind: 'workspace', evidenceRef }, 'unstarted');
        if (applied.disposition !== 'applied' || !applied.stopConfirmed) throw new StorageError('conflict', 'Workspace.prepare.recovery', 'preparation_settlement_rejected');
        createSqliteDispatchRecovery(session, options).releaseForAttempt({ id: before.attempt.id,
          project_id: row.project_id, feature_id: before.op.featureId, run_id: before.attempt.runId,
          owner_id: before.attempt.owner, host_instance_id: before.attempt.hostInstanceId,
          execution_version: before.attempt.executionVersion }, timestamp);
      });
    } catch { /* Unknown stop, identity or persistence retains the pending intent and occupancy. */ }
    finally { await lease?.release(); }
  }
}
