import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSqliteWorkRecoveryReconciliationStore } from '../../../packages/core/src/adapters/sqlite/work-recovery-reconciliation.ts';
import { createSqliteGitOperationStore } from '../../../packages/core/src/adapters/sqlite/git-operations.ts';
import { createSqliteWorkResourceAccess } from '../../../packages/core/src/adapters/sqlite/work-resources.ts';
import { canRecoverFailedVerification } from '../../../packages/core/src/adapters/sqlite/failed-verification-recovery.ts';
import { createSqliteAttemptAccess } from '../../../packages/core/src/adapters/sqlite/attempt-store.ts';
import { createSqliteVerificationStore } from '../../../packages/core/src/adapters/sqlite/verification-store.ts';
import { createSqliteWorkStartupRecoveryStore } from '../../../packages/core/src/adapters/sqlite/work-startup-recovery.ts';
import { createSqliteDispatchRecovery } from '../../../packages/core/src/adapters/sqlite/dispatch-recovery.ts';
import { createSqliteRunDispatchSettlement } from '../../../packages/core/src/adapters/sqlite/dispatch-settlement.ts';
import { readCurrentWorkspaceWriter } from '../../../packages/core/src/adapters/sqlite/workspace-writer.ts';
import { createSqliteAttemptLifecycleStore } from '../../../packages/core/src/adapters/sqlite/attempt-lifecycle-store.ts';
import { createRecoveryGitReader } from '../../../packages/core/src/adapters/fs/recovery-git-reader.ts';
import { createGitCommitDriver } from '../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import { createWorkspaceInspector } from '../../../packages/core/src/adapters/fs/workspace-inspector.ts';
import { publishGitCommitInspection } from '../../../packages/core/src/application/git-commit-evidence.ts';
import { verificationCodeIdentity } from '../../../packages/core/src/ports/verification-aggregate.ts';
import { createWorkRecoveryReconciler } from '../../../packages/core/src/application/work-recovery-reconciliation.ts';
import { createWorkResourceStopVerifier } from '../../../packages/core/src/application/work-resource-stop.ts';
import { createWorkStartupRecovery } from '../../../packages/core/src/application/work-startup-recovery.ts';
import { createWorkRecoveryResumptionService } from '../../../packages/core/src/application/work-recovery-resumption.ts';
import { BINDING_NOW, openBindingFixture, type BindingFixture } from '../../helpers/p03-6/input-binding-fixture.ts';
import { git } from '../../helpers/git-repo.ts';
import type { TaskClaimReceipt } from '../../../packages/core/src/ports/task-claim.ts';

const NOW = BINDING_NOW;
const confirm = async (identity: { launchId: string }) => ({ launchId: identity.launchId });

function seedWorkspace(f: BindingFixture, claim: TaskClaimReceipt,
  options: { readonly branch?: string; readonly baseCommit?: string; readonly canonicalPath?: string } = {}) {
  const a = claim.attempt, b = f.workspace.binding;
  const branch = options.branch ?? git(['branch', '--show-current'], f.workspace.canonicalPath).trim();
  const baseCommit = options.baseCommit ?? git(['rev-parse', 'HEAD'], f.workspace.canonicalPath).trim();
  f.session.database.prepare(`INSERT INTO managed_workspaces (id, created_at, updated_at, project_id, feature_id,
    repository_binding_id, repository_binding_revision, repo_identity, canonical_path, git_common_dir,
    branch, base_commit, head_commit, code_digest, status, preparation_operation_id, owner_id, host_instance_id,
    execution_version, run_id, attempt_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'ready', ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), NOW, NOW, f.projectId, f.featureId, b.id, b.revision, b.repoIdentity,
      options.canonicalPath ?? f.workspace.canonicalPath, b.gitCommonDir, branch, baseCommit, randomUUID(),
      a.owner, a.hostInstanceId, a.executionVersion, a.runId, a.id);
}

function recordedEvidence(f: BindingFixture) {
  const row = f.query("SELECT payload FROM state_events WHERE json_extract(payload, '$.phase') = 'recorded' ORDER BY sequence DESC LIMIT 1") as { payload: string };
  return JSON.parse(row.payload);
}

async function recoveryEvidence(f: BindingFixture, attemptId: string) {
  const row = f.query('SELECT diagnostic_ref FROM attempts WHERE id = ?', attemptId) as { diagnostic_ref: string };
  const artifact = await f.verifier.readVerifiedContent(f.projectId, row.diagnostic_ref);
  return JSON.parse(Buffer.from(artifact.content).toString()) as Record<string, any>;
}

function processIdentity() {
  return { launchId: randomUUID(), pid: 4_242, processGroupId: 4_242, startTime: 'f006-real-git-fake-process' };
}

function markRunning(f: BindingFixture, claim: TaskClaimReceipt) {
  const identity = processIdentity();
  f.session.database.prepare("UPDATE attempts SET status = 'executing', started_at = ? WHERE id = ?")
    .run(NOW, claim.attempt.id);
  f.session.database.prepare('UPDATE workspace_leases SET process_identity = ? WHERE owner_id = ?')
    .run(JSON.stringify({ schemaVersion: 2, ...identity }), claim.attempt.id);
  return identity;
}

function seedStoppedSession(f: BindingFixture, claim: TaskClaimReceipt, options: {
  readonly providerSessionId?: string | null;
  readonly nativeRef?: string | null;
  readonly active?: boolean;
  readonly ended?: boolean;
} = {}) {
  const a = claim.attempt;
  f.session.database.prepare(`INSERT INTO sessions (id, created_at, updated_at, revision, project_id, attempt_id,
    parent_session_id, kind, title, purpose, runtime, adapter_version, provider_session_id, status,
    execution_stage, input_ref, result_ref, last_activity_at, started_at, ended_at, stopped_at, native_ref,
    recording_watermark, recording_gaps)
    VALUES (?, ?, ?, 1, ?, ?, NULL, 'work', NULL, 'work', 'fake', '1', ?, ?,
      'runtime', ?, NULL, ?, ?, ?, ?, ?, 5, NULL)`)
    .run(`session-${a.id}`, NOW, NOW, f.projectId, a.id, options.providerSessionId ?? null,
      options.active ? 'started' : options.ended ? 'ended' : 'stopped', a.inputRef,
      NOW, NOW, options.active ? null : NOW, options.active || options.ended ? null : NOW, options.nativeRef ?? null);
}
async function publishJson(f: BindingFixture, value: unknown): Promise<string> {
  const body = Buffer.from(JSON.stringify(value));
  return (await f.publisher.publishArtifact({ projectId: f.projectId, kind: 'workspace_evidence',
    mediaType: 'application/json', expectedHash: createHash('sha256').update(body).digest('hex'),
    locator: `evidence/${randomUUID()}.json`, content: [body] })).artifact.id;
}

function recoveryStack(f: BindingFixture, options: {
  readonly onFinalize?: () => void;
  readonly onPublish?: (evidence: unknown) => void;
  readonly stopConfirmed?: boolean;
  readonly verificationCodeDigests?: readonly string[];
} = {}) {
  let failure: unknown;
  const stopVerifier = createWorkResourceStopVerifier({
    process: { recoverStop: async () => ({ confirmed: options.stopConfirmed ?? true }) },
    finalize: async () => { options.onFinalize?.(); return true; },
  });
  const resources = createSqliteWorkResourceAccess(f.session, {
    workspaceAuthority: f.authority, stopVerifier, nowUtcMs: () => NOW,
  });
  const store = createSqliteWorkRecoveryReconciliationStore(f.session, {
    resources, nowUtcMs: () => NOW,
  });
  const reconciler = createWorkRecoveryReconciler({
    store: { ...store, load(source) {
      const snapshot = store.load(source);
      return options.verificationCodeDigests === undefined ? snapshot : { ...snapshot,
        verificationCodeDigests: options.verificationCodeDigests };
    } },
    inspect: (_projectId, baseline) => createWorkspaceInspector({
      authorizedRoots: [f.box.root], confirmProcessIdentity: confirm,
    }).inspect(baseline),
    git: createRecoveryGitReader({ driverFor: () => createGitCommitDriver({ confirmProcessIdentity: confirm }) }),
    artifacts: f.verifier,
    stopVerifier,
    publishEvidence: (_projectId, evidence) => {
      options.onPublish?.(evidence);
      return publishJson(f, evidence);
    },
    nowUtcMs: () => NOW,
  });
  const startup = createWorkStartupRecovery({
    store: createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => NOW }),
    process: { recoverStop: async () => ({ confirmed: options.stopConfirmed ?? true }) },
    publishEvidence: (_projectId, evidence) => publishJson(f, evidence),
    reconcile: async evidence => {
      try { return await reconciler.reconcile(evidence); }
      catch (error) { failure = error; throw error; }
    },
    nowUtcMs: () => NOW,
  });
  return { startup, reconciler, stopVerifier, resources, store, failure: () => failure };
}

describe.skipIf(process.platform !== 'darwin')('P03-9 / F-006 recovery reconciliation', () => {
  it('bounds recording artifact recovery by the session locator index', async () => {
    const f = await openBindingFixture();
    try {
      const claim = f.claimAndLaunch('t-1').receipt;
      seedWorkspace(f, claim); markRunning(f, claim); seedStoppedSession(f, claim);
      const prefix = `sessions/session-${claim.attempt.id}/`;
      const ids: string[] = [];
      for (const locator of [`${prefix}unindexed.json`, `${prefix}chunk.json`, `${prefix.slice(0, -1)}-other/chunk.json`]) {
        const body = Buffer.from('{}');
        ids.push((await f.publisher.publishArtifact({ projectId: f.projectId, kind: 'workspace_evidence',
          mediaType: 'application/json', expectedHash: createHash('sha256').update(body).digest('hex'),
          locator, content: [body] })).artifact.id);
      }
      const source = createSqliteWorkStartupRecoveryStore(f.session).fence().targets[0]!;
      const stack = recoveryStack(f);
      const prepare = vi.spyOn(f.session.database, 'prepare');
      const snapshot = stack.store.load({ ...source, schemaVersion: 1, kind: 'work-startup-recovery',
        stopConfirmed: true, observedAtUtcMs: NOW, workspaceReconciled: false });
      const sql = prepare.mock.calls.map(call => call[0]).find(sql => sql.startsWith('SELECT id FROM artifacts'))!;
      prepare.mockRestore();
      expect(snapshot.artifacts.map(artifact => artifact.id)).toEqual(expect.arrayContaining(ids.slice(0, 2)));
      expect(snapshot.artifacts.map(artifact => artifact.id)).not.toContain(ids[2]);
      const parameters = sql.includes('LIKE') ? [f.projectId, `${prefix}%`] : [f.projectId, prefix, `${prefix.slice(0, -1)}0`];
      const plan = f.session.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as { detail: string }[];
      expect(plan.map(row => row.detail).join('\n')).toMatch(/storage_locator>\? AND storage_locator<\?/);
      expect(plan.map(row => row.detail).join('\n')).not.toContain('TEMP B-TREE');
    } finally { f.close(); }
  });
  it.each([false, true])('settles a cancelled dispatch with recording gaps only with confirmed workflow stop evidence: %s', async confirmed => {
    const f = await openBindingFixture();
    try {
      const claim = f.claimAndLaunch('t-1').receipt;
      const a = claim.attempt, db = f.session.database;
      seedWorkspace(f, claim); seedStoppedSession(f, claim);
      db.prepare("UPDATE attempts SET status='cancelled',ended_at=? WHERE id=?").run(NOW, a.id);
      db.prepare("UPDATE runs SET status='cancelled' WHERE id=?").run(a.runId);
      db.prepare("UPDATE managed_workspaces SET status='retained'").run();
      db.prepare("UPDATE sessions SET recording_gaps='[\"recording_failed:aborted\"]' WHERE attempt_id=?").run(a.id);
      db.prepare('DELETE FROM workspace_leases WHERE owner_id=?').run(a.id);
      const batch = db.prepare('SELECT batch_id FROM runs WHERE id=?').get(a.runId) as {batch_id:string};
      db.prepare(`INSERT INTO execution_stop_operations(id,created_at,updated_at,project_id,command_id,target_kind,target_id,
        batch_id,run_id,reason,status,requested_at,settled_at,stop_confirmed,evidence_ref)
        VALUES(?,?,?,?,?,'run',?,?,?,'user_cancel',?, ?,?,?,?)`).run(
          'confirmed-cancel',NOW,NOW,f.projectId,'cancel-command',a.runId,batch.batch_id,a.runId,
          confirmed ? 'stopped':'uncertain',NOW,NOW,confirmed?1:0,'stop-evidence');
      const before = db.prepare('SELECT * FROM attempts').all();
      f.session.transactWrite('test.cancel-recovery', () => createSqliteDispatchRecovery(f.session, {nowUtcMs:()=>NOW}).fence(NOW));
      const claims = db.prepare('SELECT state FROM run_dispatch_claims WHERE run_id=?').all(a.runId);
      expect(claims.length).toBeGreaterThan(0);
      expect(claims.every(row => (row as {state:string}).state === (confirmed?'released':'quarantined'))).toBe(true);
      expect(db.prepare('SELECT * FROM attempts').all()).toEqual(before);
      expect(db.prepare('SELECT recording_gaps FROM sessions WHERE attempt_id=?').get(a.id))
        .toEqual({recording_gaps:'["recording_failed:aborted"]'});
    } finally { f.close(); }
  });
  it.each(['stopped', 'released', 'released-restarted', 'released-unknown', 'released-extended', 'released-extended-unknown', 'released-replaced', 'unknown', 'active-session', 'stale-task'] as const)(
    'recovers an exhausted code verifier only after same-writer stop verification: %s', async mode => {
      const f = await openBindingFixture();
      try {
        const claim = f.claimAndLaunch('t-1'), a = claim.receipt.attempt;
        seedWorkspace(f, claim.receipt); markRunning(f, claim.receipt);
        seedStoppedSession(f, claim.receipt, { active: mode === 'active-session' });
        const resultRef = await publishJson(f, { kind: 'test-verifier-evidence' });
        if (mode !== 'active-session') f.session.database.prepare("UPDATE sessions SET result_ref=? WHERE attempt_id=?").run(resultRef, a.id);
        if (mode.startsWith('released')) {
          const verification = createSqliteVerificationStore(f.session);
          verification.createVerificationBatch({ batchId: 'failed-code-check', projectId: f.projectId, featureId: f.featureId,
            runId: f.runId, taskId: a.taskId, attemptId: a.id, executionVersion: a.executionVersion, operation: 'TaskVerification.local',
            codeDigest: 'ab'.repeat(32), policyDigest: a.inputSnapshot.approval!.checkPolicyDigest, environmentSummary: {},
            checkSnapshot: [{ checkKey: 'local', scope: 'task', kind: 'command', argv: ['/usr/bin/true'], cwdRef: null,
              environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }],
            selection: { schemaVersion: 1, mode: 'candidates', reason: 'local', selectedCheckKeys: ['local'] }, startedAtUtcMs: NOW });
          f.session.database.prepare('INSERT INTO verification_processes (batch_id,check_key,process_identity) VALUES (?,?,?)')
            .run('failed-code-check', 'local', JSON.stringify(processIdentity()));
          f.session.database.prepare('DELETE FROM workspace_leases WHERE owner_id=?').run(a.id);
        }
        f.session.database.prepare("UPDATE attempts SET status='failed',error_kind='code_failure',execution_stage='verification',ended_at=? WHERE id=?").run(NOW, a.id);
        f.session.database.prepare("UPDATE tasks SET status='failed',execution_version=execution_version+? WHERE id='t-1'").run(mode === 'stale-task' ? 1 : 0);
        f.session.database.prepare("UPDATE managed_workspaces SET status='quarantined'").run();
        f.session.database.prepare("UPDATE workspace_leases SET state='quarantined' WHERE owner_id=?").run(a.id);
        f.session.database.prepare("UPDATE runs SET status='paused',reason='code_attempts_exhausted' WHERE id=?").run(f.runId);
        if (mode.startsWith('released')) f.session.database.transaction(() =>
          createSqliteDispatchRecovery(f.session).releaseForRun(f.runId, NOW, 'test_stopped'))();
        if (mode === 'released-extended' || mode === 'released-extended-unknown' || mode === 'released-replaced') {
          // An explicit verifier retry adds a trusted process after a persisted stop observation.
          const previous = recoveryStack(f, { stopConfirmed: false, verificationCodeDigests: ['ab'.repeat(32)] });
          expect(await previous.startup.recoverFailedVerification({ projectId: f.projectId, targetKind: 'run', targetId: f.runId }))
            .toEqual({ settled: false });
          const body = recordedEvidence(f);
          expect(body.verificationProcesses).toHaveLength(1);
          if (mode === 'released-replaced') {
            expect(() => f.session.database.prepare('UPDATE verification_processes SET process_identity=? WHERE batch_id=?')
              .run(JSON.stringify(processIdentity()), 'failed-code-check')).toThrow('verification process identity immutable');
            const store = createSqliteWorkStartupRecoveryStore(f.session);
            const target = store.fenceFailedVerificationTargets!(f.projectId, 'run', f.runId)[0]!;
            for (const verificationProcesses of [[], [processIdentity()], [...target.verificationProcesses!, processIdentity()]]) {
              expect(() => store.readObservation({ ...target, verificationProcesses }))
                .toThrow('Recovery observation identity changed');
            }
            expect(f.query('SELECT status FROM managed_workspaces')).toEqual({ status: 'quarantined' });
            return;
          } else {
            const extra = { ...processIdentity(), pid: 4243, processGroupId: 4243 };
            f.session.database.prepare('INSERT INTO verification_processes (batch_id,check_key,process_identity) VALUES (?,?,?)')
              .run('failed-code-check', 'retry', JSON.stringify(extra));
          }
        }
        const history = f.query('SELECT * FROM attempts WHERE id=?', a.id);
        const counters = f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
        const stack = recoveryStack(f, { stopConfirmed: mode !== 'unknown' && mode !== 'released-unknown' && mode !== 'released-extended-unknown', verificationCodeDigests: ['ab'.repeat(32)] });
        if (mode === 'released-restarted') createSqliteWorkStartupRecoveryStore(f.session).fence();
        const result = await stack.startup.recoverFailedVerification({ projectId: f.projectId, targetKind: 'run', targetId: f.runId });
        const recovered = mode === 'stopped' || mode === 'released' || mode === 'released-restarted' || mode === 'released-extended';
        expect(result).toEqual({ settled: recovered });
        expect(f.query('SELECT * FROM attempts WHERE id=?', a.id)).toEqual(history);
        expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(counters);
        expect(f.query("SELECT status FROM tasks WHERE id='t-1'")).toEqual({ status: recovered ? 'pending' : 'failed' });
        expect(f.query('SELECT status FROM managed_workspaces')).toEqual({ status: recovered ? 'retained' : 'quarantined' });
      } finally { f.close(); }
    });
  it.each(['stopped', 'unknown', 'active-session', 'stale-task', 'user-pause', 'user-pause-batch', 'user-pause-feature', 'user-pause-unknown', 'restart', 'restart-unknown', 'restart-batch', 'restart-feature', 'restart-released', 'restart-released-unknown', 'restart-released-history', 'restart-released-history-unknown'] as const)(
    'recovers quarantined code rework with a pending Task only in authorized explicit scope: %s', async mode => {
      const f = await openBindingFixture();
      try {
        const claim = f.claimAndLaunch('t-1'), a = claim.receipt.attempt;
        seedWorkspace(f, claim.receipt); markRunning(f, claim.receipt);
        seedStoppedSession(f, claim.receipt, { active: mode === 'active-session' });
        const resultRef = await publishJson(f, { kind: 'test-verifier-evidence' });
        if (mode !== 'active-session') f.session.database.prepare('UPDATE sessions SET result_ref=? WHERE attempt_id=?').run(resultRef, a.id);
        f.session.database.prepare("UPDATE attempts SET status='failed',error_kind='code_failure',execution_stage='verification',ended_at=? WHERE id=?").run(NOW, a.id);
        f.session.database.prepare("UPDATE tasks SET status='pending',execution_version=execution_version+? WHERE id='t-1'").run(mode === 'stale-task' ? 1 : 0);
        f.session.database.prepare("UPDATE workspace_leases SET state='quarantined' WHERE owner_id=?").run(a.id);
        if (mode.startsWith('restart-released')) {
          const verification = createSqliteVerificationStore(f.session);
          verification.createVerificationBatch({ batchId: 'restart-code-check', projectId: f.projectId, featureId: f.featureId,
            runId: f.runId, taskId: a.taskId, attemptId: a.id, executionVersion: a.executionVersion, operation: 'TaskVerification.local',
            codeDigest: 'ab'.repeat(32), policyDigest: a.inputSnapshot.approval!.checkPolicyDigest, environmentSummary: {},
            checkSnapshot: [{ checkKey: 'local', scope: 'task', kind: 'command', argv: ['/usr/bin/true'], cwdRef: null,
              environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }],
            selection: { schemaVersion: 1, mode: 'candidates', reason: 'local', selectedCheckKeys: ['local'] }, startedAtUtcMs: NOW });
          f.session.database.prepare('INSERT INTO verification_processes (batch_id,check_key,process_identity) VALUES (?,?,?)')
            .run('restart-code-check', 'local', JSON.stringify(processIdentity()));
          if (mode.startsWith('restart-released-history')) {
            f.session.database.prepare("UPDATE runs SET status='paused',reason='infrastructure_error' WHERE id=?").run(f.runId);
            const startupStore = createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => NOW });
            const oldTarget = startupStore.fenceFailedVerificationTargets!(f.projectId, 'run', f.runId)[0]!;
            const oldEvidence = { ...oldTarget, schemaVersion: 1 as const, kind: 'work-startup-recovery' as const,
              stopConfirmed: true, observedAtUtcMs: NOW, workspaceReconciled: false as const,
              gaps: [...oldTarget.gaps, 'workspace_not_reconciled'] };
            startupStore.observed(oldEvidence, resultRef);
          }
          f.session.database.prepare('DELETE FROM workspace_leases WHERE owner_id=?').run(a.id);
          f.session.database.prepare("UPDATE managed_workspaces SET status='retained'").run();
          f.session.database.transaction(() => createSqliteDispatchRecovery(f.session).releaseForRun(f.runId, NOW, 'test_stopped'))();
        }
        const reason = mode.startsWith('restart') ? 'restart_recovery' : mode.startsWith('user-pause') ? 'user_pause' : 'infrastructure_error';
        f.session.database.prepare("UPDATE runs SET status='paused',reason=? WHERE id=?").run(reason, f.runId);
        if (mode.startsWith('restart')) f.session.database.prepare("UPDATE runs SET status='interrupted' WHERE id=?").run(f.runId);
        const history = f.query('SELECT * FROM attempts WHERE id=?', a.id);
        const counters = f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
        const stack = recoveryStack(f, { stopConfirmed: mode !== 'unknown' && mode !== 'user-pause-unknown' && mode !== 'restart-unknown' && mode !== 'restart-released-unknown' && mode !== 'restart-released-history-unknown', verificationCodeDigests: ['ab'.repeat(32)] });
        const targetKind = mode === 'user-pause-batch' || mode === 'restart-batch' ? 'batch' : mode === 'user-pause-feature' || mode === 'restart-feature' ? 'feature' : 'run';
        const targetId = targetKind === 'run' ? f.runId : targetKind === 'feature' ? f.featureId : (f.query('SELECT batch_id FROM runs WHERE id=?', f.runId) as { batch_id: string }).batch_id;
        const recovered = mode === 'stopped' || mode === 'user-pause' || mode === 'restart' || mode === 'restart-released' || mode === 'restart-released-history';
        expect(await stack.startup.recoverFailedVerification({ projectId: f.projectId, targetKind, targetId }))
          .toEqual({ settled: recovered });
        expect(f.query('SELECT status,reason FROM runs WHERE id=?', f.runId)).toEqual({ status: mode.startsWith('restart') && !recovered ? 'interrupted' : 'paused', reason: mode.startsWith('restart') && recovered ? 'infrastructure_error' : reason });
        expect(f.query('SELECT * FROM attempts WHERE id=?', a.id)).toEqual(history);
        expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(counters);
        expect(f.query("SELECT status FROM tasks WHERE id='t-1'")).toEqual({ status: 'pending' });
        expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: recovered || mode.startsWith('restart-released') ? 0 : 3 });
      } finally { f.close(); }
    });

  it.each([true, false])('explicitly invalidates an interrupted incomplete verifier only after confirmed stop: %s', async stopped => {
    const f = await openBindingFixture();
    try {
      const claim = f.claimAndLaunch('t-1'), a = claim.receipt.attempt;
      seedWorkspace(f, claim.receipt); markRunning(f, claim.receipt); seedStoppedSession(f, claim.receipt);
      f.session.database.prepare("UPDATE attempts SET status='verifying',execution_stage='verification' WHERE id=?").run(a.id);
      f.session.database.prepare("UPDATE runs SET status='paused',reason='task_verification_failed' WHERE id=?").run(f.runId);
      const verification = createSqliteVerificationStore(f.session);
      verification.createVerificationBatch({ batchId: 'incomplete-check', projectId: f.projectId, featureId: f.featureId,
        runId: f.runId, taskId: a.taskId, attemptId: a.id, executionVersion: a.executionVersion, operation: 'TaskVerification.local',
        codeDigest: 'ab'.repeat(32), policyDigest: a.inputSnapshot.approval!.checkPolicyDigest, environmentSummary: {},
        checkSnapshot: [{ checkKey: 'local', scope: 'task', kind: 'command', argv: ['/usr/bin/true'], cwdRef: null,
          environmentRef: null, timeout: 1000, required: true, requirementRefs: [] }],
        selection: { schemaVersion: 1, mode: 'candidates', reason: 'local', selectedCheckKeys: ['local'] }, startedAtUtcMs: NOW });
      const history = verification.getVerificationBatch(f.projectId, 'incomplete-check');
      const budget = f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
      const stack = recoveryStack(f, { stopConfirmed: stopped });
      await stack.startup.recover();
      const sources = createSqliteWorkStartupRecoveryStore(f.session).loadRunReceiptBacklogSources!(f.projectId, 'run', f.runId);
      expect(sources).toHaveLength(1);
      const outcome = await stack.reconciler.resolve(sources[0]!);
      expect(outcome.status, JSON.stringify(outcome)).toBe(stopped ? 'reconciled' : 'quarantined');
      expect(verification.getVerificationBatch(f.projectId, 'incomplete-check')).toEqual(history);
      expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(budget);
      expect(f.query("SELECT status FROM tasks WHERE id='t-1'")).toEqual({ status: stopped ? 'pending' : 'running' });
      if (stopped) expect((await recoveryEvidence(f, a.id)).verificationRequiresRecheck).toBe(true);
      else expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: 3 });
    } finally { f.close(); }
  });
  it.each(['stopped', 'unknown', 'active-session', 'stale-task'] as const)(
    'recovers only the failed verifier online without a global fence: %s', async mode => {
      const f = await openBindingFixture({ secondTask: true });
      try {
        const claim = f.claimAndLaunch('t-1');
        seedWorkspace(f, claim.receipt);
        markRunning(f, claim.receipt);
        seedStoppedSession(f, claim.receipt, { active: mode === 'active-session' });
        f.session.database.prepare("UPDATE attempts SET status='failed',error_kind='non_code_failure',execution_stage='verification',ended_at=? WHERE id=?")
          .run(NOW, claim.receipt.attempt.id);
        f.session.database.prepare("UPDATE tasks SET status='pending',execution_version=execution_version+? WHERE id='t-1'")
          .run(mode === 'stale-task' ? 1 : 0);
        f.session.database.prepare("UPDATE tasks SET status='passed' WHERE id='t-2'").run();
        f.session.database.prepare("UPDATE workspace_leases SET state='quarantined' WHERE owner_id=?").run(claim.receipt.attempt.id);
        f.session.database.prepare("UPDATE runs SET status='paused',reason='infrastructure_error' WHERE id=?").run(f.runId);
        const history = f.query('SELECT * FROM attempts WHERE id=?', claim.receipt.attempt.id);
        const counters = f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
        const stack = recoveryStack(f, { stopConfirmed: mode !== 'unknown', verificationCodeDigests: ['ab'.repeat(32)] });
        const sources = createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => NOW });
        let scans = 0;
        const service = createWorkRecoveryResumptionService({
          startupRecovery: { state: stack.startup.state, retry: async () => { scans++; throw new Error('Live recovery must not scan other Runs'); },
            recoverFailedVerification: input => stack.startup.recoverFailedVerification(input) },
          sources, reconciler: stack.reconciler,
        });
        const input = { projectId: f.projectId, targetKind: 'run' as const, targetId: f.runId };
        expect(await service.settleReceiptBacklog({ ...input, projectId: randomUUID() })).toEqual({ settled: false });
        const result = await service.settleReceiptBacklog(input);
        expect(result).toEqual({ settled: mode === 'stopped' });
        expect(scans).toBe(0);
        expect(stack.startup.state()).toEqual({ status: 'idle', reason: null });
        expect(f.query('SELECT * FROM attempts WHERE id=?', claim.receipt.attempt.id)).toEqual(history);
        expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(counters);
        expect(f.query("SELECT status FROM tasks WHERE id='t-2'")).toEqual({ status: 'passed' });
        expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: mode === 'stopped' ? 0 : 3 });
        if (mode === 'stopped') {
          expect(await service.settleReceiptBacklog(input)).toEqual({ settled: false });
          expect(scans).toBe(0);
        }
      } finally { f.close(); }
    });
  it.each([true, false])('explicitly releases stopped verification for recheck after code changes, stop=%s', async stopped => {
    const f = await openBindingFixture();
    try {
      const claim = f.claimAndLaunch('t-1');
      seedWorkspace(f, claim.receipt);
      markRunning(f, claim.receipt);
      seedStoppedSession(f, claim.receipt);
      f.session.database.prepare("UPDATE attempts SET status='verifying',execution_stage='verification' WHERE id=?").run(claim.receipt.attempt.id);
      f.session.database.prepare("UPDATE runs SET status='paused',reason='task_commit_output_limit' WHERE id=?").run(f.runId);
      const before = f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
      const stack = recoveryStack(f, { stopConfirmed: stopped, verificationCodeDigests: ['ab'.repeat(32)] });
      await stack.startup.recover();
      expect((await recoveryEvidence(f, claim.receipt.attempt.id)).gaps).toContain('verification_code_changed');
      const sources = createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => NOW })
        .loadRunReceiptBacklogSources!(f.projectId, 'run', f.runId);
      expect(sources).toHaveLength(1);
      const result = await stack.reconciler.resolve(sources[0]!);
      expect(result.status, JSON.stringify(result)).toBe(stopped ? 'reconciled' : 'quarantined');
      expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(before);
      expect(f.query('SELECT status FROM attempts WHERE id=?', claim.receipt.attempt.id)).toEqual({ status: 'interrupted' });
      if (stopped) {
        expect(f.query("SELECT status FROM tasks WHERE id='t-1'")).toEqual({ status: 'pending' });
        expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: 0 });
        expect((await recoveryEvidence(f, claim.receipt.attempt.id)).verificationRequiresRecheck).toBe(true);
        expect(await stack.reconciler.resolve(sources[0]!)).toMatchObject({ alreadyReconciled: true });
      } else expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: 3 });
    } finally { f.close(); }
  });
  it.each(['superseded', 'ended-with-proof', 'ended-without-proof', 'failed-replacement', 'no-successor', 'still-writer', 'unknown-stop', 'active-session', 'lease-retained'] as const)(
    'keeps stopped recovery history without blocking a successful replacement: %s', async mode => {
      const f = await openBindingFixture();
      try {
        const claim = f.claimAndLaunch('t-1');
        const ended = mode === 'ended-with-proof' || mode === 'ended-without-proof';
        seedWorkspace(f, claim.receipt); markRunning(f, claim.receipt); seedStoppedSession(f, claim.receipt, { ended });
        const id = claim.receipt.attempt.id;
        f.session.database.prepare("UPDATE attempts SET status='cancelled',execution_stage='runtime',ended_at=? WHERE id=?").run(NOW, id);
        f.session.database.prepare("UPDATE tasks SET status='cancelled' WHERE id='t-1'").run();
        f.session.database.prepare("UPDATE runs SET status='paused',reason='user_pause' WHERE id=?").run(f.runId);
        const stopConfirmed = mode !== 'unknown-stop' && mode !== 'ended-without-proof';
        const stack = recoveryStack(f, { stopConfirmed });
        await stack.startup.recover();
        const store = createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => NOW });
        expect(store.loadRunReceiptBacklogSources!(f.projectId, 'run', f.runId)).toHaveLength(1);
        const { phase: _phase, evidenceRef: _evidenceRef, ...observed } = recordedEvidence(f);
        const reprobed = { ...observed, stopConfirmed, observedAtUtcMs: NOW + 1,
          observationRevision: (observed.observationRevision ?? 1) + 1, observationKind: 'reprobe' as const,
          previousObservationAtUtcMs: observed.observedAtUtcMs };
        store.observed(reprobed, await publishJson(f, reprobed));
        const prior = f.query('SELECT * FROM attempts WHERE id=?', id) as Record<string, any>;
        if (mode !== 'lease-retained') f.session.database.prepare('DELETE FROM workspace_leases WHERE owner_id=?').run(id);
        if (mode !== 'lease-retained') f.session.database.transaction(() => createSqliteDispatchRecovery(f.session).releaseForRun(f.runId, NOW, 'test_stopped'))();
        f.session.database.prepare("UPDATE tasks SET status=?,execution_version=2 WHERE id='t-1'").run(mode === 'failed-replacement' ? 'failed' : 'passed');
        const successorId = randomUUID();
        {
          const successor = { ...prior, id: successorId, status: mode === 'no-successor' || mode === 'failed-replacement' ? 'failed' : 'succeeded', execution_version: 2, number: 2,
            ...(mode === 'failed-replacement' ? { error_kind: 'code_failure', execution_stage: 'verification' } : {}),
            session_id: `session-${successorId}`, invocation_id: randomUUID() };
          const columns = Object.keys(successor);
          f.session.database.prepare(`INSERT INTO attempts (${columns.join(',')}) VALUES (${columns.map(c => `@${c}`).join(',')})`).run(successor);
          seedStoppedSession(f, { ...claim.receipt, attempt: { ...claim.receipt.attempt, id: successorId, executionVersion: 2 } });
        }
        if (mode !== 'still-writer') {
          f.session.database.prepare('DELETE FROM managed_workspaces WHERE feature_id=?').run(f.featureId);
          seedWorkspace(f, { ...claim.receipt, attempt: { ...claim.receipt.attempt, id: successorId, executionVersion: 2 } });
        }
        if (mode === 'active-session') {
          f.session.database.prepare('DELETE FROM sessions WHERE attempt_id=?').run(id);
          seedStoppedSession(f, claim.receipt, { active: true });
        }
        const events = f.session.database.prepare('SELECT * FROM state_events WHERE attempt_id=? ORDER BY sequence').all(id);
        const available = store.loadRunReceiptBacklogSources!(f.projectId, 'run', f.runId);
        const workspace = f.query('SELECT id FROM managed_workspaces') as { id: string };
        expect(available, JSON.stringify({ source: available.map(s => ({ stopped: s.stopConfirmed, gaps: s.gaps })), status: prior.status,
          writer: readCurrentWorkspaceWriter(f.session, f.projectId, workspace.id),
          dispatch: createSqliteDispatchRecovery(f.session).link(prior as any),
          sessions: f.session.database.prepare('SELECT attempt_id,status FROM sessions').all() }))
          .toHaveLength(mode === 'superseded' || mode === 'failed-replacement' ? 0 : 1);
        expect(f.query('SELECT * FROM attempts WHERE id=?', id)).toEqual(prior);
        expect(f.session.database.prepare('SELECT * FROM state_events WHERE attempt_id=? ORDER BY sequence').all(id)).toEqual(events);
        if (ended) {
          f.session.database.prepare("UPDATE attempts SET status='interrupted', session_id=? WHERE id=?").run(`session-${id}`, id);
          const settlement = createSqliteRunDispatchSettlement(f.session).read({ projectId: f.projectId, runId: f.runId });
          expect(settlement.stopUncertain, JSON.stringify(reprobed)).toBe(mode === 'ended-without-proof');
        }
      } finally { f.close(); }
    });

  it.each(['stopped', 'historical', 'unknown', 'cleanup_unknown', 'bad_evidence', 'input_blocked', 'input_unknown', 'input_other_error', 'service_close', 'service_close_released', 'service_close_reason_released', 'user_cancelled', 'user_cancelled_released'] as const)('explicitly recovers a failed Runtime without reusing incomplete recordings: %s', async mode => {
    const f = await openBindingFixture({ secondTask: true });
    try {
      const claim = f.claimAndLaunch('t-1');
      seedWorkspace(f, claim.receipt);
      markRunning(f, claim.receipt);
      seedStoppedSession(f, claim.receipt);
      const sessionId = `session-${claim.receipt.attempt.id}`;
      const inputFailure = mode.startsWith('input_');
      const closed = mode.startsWith('service_close') || mode.startsWith('user_cancelled');
      f.session.database.prepare("UPDATE attempts SET status='failed',error_kind='provider',execution_stage='runtime',ended_at=?,session_id=? WHERE id=?")
        .run(NOW, sessionId, claim.receipt.attempt.id);
      f.session.database.prepare("UPDATE tasks SET status='failed' WHERE id='t-1'").run();
      f.session.database.prepare("UPDATE tasks SET status='passed' WHERE id='t-2'").run();
      f.session.database.prepare("UPDATE runs SET status='paused',reason='runtime_failed' WHERE id=?").run(f.runId);
      if (inputFailure) {
        f.session.database.prepare("UPDATE attempts SET error_kind='process' WHERE id=?").run(claim.receipt.attempt.id);
        f.session.database.prepare("UPDATE runs SET reason='category_not_switchable' WHERE id=?").run(f.runId);
      }
      if (closed) {
        f.session.database.prepare("UPDATE attempts SET status='cancelled',error_kind=NULL WHERE id=?").run(claim.receipt.attempt.id);
        f.session.database.prepare("UPDATE tasks SET status='cancelled' WHERE id='t-1'").run();
        f.session.database.prepare("UPDATE runs SET reason='user_pause' WHERE id=?").run(f.runId);
        if (mode === 'service_close_reason_released') f.session.database.prepare("UPDATE runs SET reason='service_close' WHERE id=?").run(f.runId);
      }
      const attempt = createSqliteAttemptAccess(f.session).getAttempt(f.projectId, claim.receipt.attempt.id);
      const ref = await publishJson(f, { schemaVersion: 1, kind: 'runtime-settlement',
        identity: { projectId: f.projectId, featureId: f.featureId, runId: f.runId, taskId: attempt.taskId,
          attemptId: mode === 'bad_evidence' ? randomUUID() : attempt.id, sessionId,
          invocationId: attempt.invocationId, executionVersion: attempt.executionVersion,
          owner: attempt.owner, hostInstanceId: attempt.hostInstanceId },
        execution: { result: { terminal: 'failed', reason: inputFailure ? 'required_input_blocked' : 'stream_interrupted' },
          failure: { kind: inputFailure ? 'process' : 'provider', reason: mode === 'input_other_error' ? 'other_error' : inputFailure ? 'required_input_blocked' : 'stream_interrupted' } },
        ...(closed ? { control: { reason: mode.startsWith('service_close') ? 'service_close' : 'user_cancelled', cancel: 'accepted' } } : {}),
        stop: { evidence: { confirmed: true } }, recording: { complete: inputFailure,
          cleanupStatus: mode === 'cleanup_unknown' ? 'cleanup_unconfirmed' : 'confirmed',
          gaps: inputFailure ? [] : closed ? ['recording_failed:aborted'] : ['usage_scope_unknown', 'recording_failed:recording_scope_incomplete'] } });
      const gaps = JSON.stringify(inputFailure ? [] : closed ? ['recording_required', 'terminal_watermark_unknown', 'recording_failed:aborted'] : ['recording_required', 'usage_scope_unknown', 'recording_failed:recording_scope_incomplete']);
      const diagnosticRef = inputFailure || mode.endsWith('_released') ? await publishJson(f, { evidenceRefs: [ref] }) : ref;
      f.session.database.prepare('UPDATE attempts SET diagnostic_ref=? WHERE id=?').run(diagnosticRef, attempt.id);
      f.session.database.prepare('UPDATE sessions SET result_ref=?,recording_gaps=? WHERE id=?').run(ref, gaps, sessionId);
      const beforeAttempt = f.query('SELECT * FROM attempts WHERE id=?', attempt.id);
      const beforeBudget = f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
      if (mode.endsWith('_released')) {
        f.session.database.prepare('DELETE FROM workspace_leases WHERE owner_id=?').run(attempt.id);
        f.session.database.transaction(() => createSqliteDispatchRecovery(f.session).releaseForRun(f.runId, NOW, 'test_stopped'))();
        f.session.database.prepare("UPDATE managed_workspaces SET status='quarantined' WHERE feature_id=?").run(f.featureId);
        if (mode === 'service_close_reason_released') f.session.database.prepare("UPDATE managed_workspaces SET status='retained' WHERE feature_id=?").run(f.featureId);
      }
      let stack = recoveryStack(f, { stopConfirmed: mode !== 'unknown' && mode !== 'historical' && mode !== 'input_unknown' });
      await stack.startup.recover();
      if (mode.endsWith('_released')) {
        await stack.startup.recoverFailedVerification({ projectId: f.projectId, targetKind: 'run', targetId: f.runId });
      }
      if (mode === 'historical') {
        stack = recoveryStack(f, { stopConfirmed: true });
        await stack.startup.recover();
      }
      const sources = createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => NOW })
        .loadRunReceiptBacklogSources?.(f.projectId, 'run', f.runId);
      expect(sources).toHaveLength(1);
      const source = sources![0]!;
      const result = await stack.reconciler.resolve(source);
      const recovered = mode === 'stopped' || mode === 'historical' || mode === 'input_blocked' || mode.startsWith('service_close');
      expect(result.status, JSON.stringify(result)).toBe(recovered ? 'reconciled' : 'quarantined');
      expect(f.query('SELECT * FROM attempts WHERE id=?', attempt.id)).toEqual(beforeAttempt);
      expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(beforeBudget);
      expect(f.query("SELECT status FROM tasks WHERE id='t-2'")).toEqual({ status: 'passed' });
      expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: recovered || mode.endsWith('_released') ? 0 : 3 });
      expect(f.query('SELECT recording_gaps FROM sessions WHERE id=?', sessionId)).toEqual({ recording_gaps: gaps });
      if (recovered) {
        expect(f.query("SELECT status FROM tasks WHERE id='t-1'")).toEqual({ status: 'pending' });
        const evidence = JSON.parse(Buffer.from((await f.verifier.readVerifiedContent(f.projectId, result.evidenceRef!)).content).toString());
        expect(evidence.recording).toMatchObject({ continuation: 'none', gaps: expect.arrayContaining(inputFailure ? [] : closed ? ['recording_failed:aborted'] : ['usage_scope_unknown']) });
        expect(await stack.reconciler.resolve(source)).toMatchObject({ alreadyReconciled: true });
      }
    } finally { f.close(); }
  });
  it.each(['stopped', 'changed', 'unknown', 'stale-task'] as const)('reconciles a non-code verification failure only with current ownership and stopped processes: %s', async mode => {
    const f = await openBindingFixture({ secondTask: true });
    try {
      const claim = f.claimAndLaunch('t-1');
      seedWorkspace(f, claim.receipt);
      markRunning(f, claim.receipt);
      seedStoppedSession(f, claim.receipt);
      f.session.database.prepare("UPDATE attempts SET status='failed', error_kind='non_code_failure', execution_stage='verification', ended_at=? WHERE id=?")
        .run(NOW, claim.receipt.attempt.id);
      f.session.database.prepare("UPDATE tasks SET status='pending', execution_version=execution_version+? WHERE id='t-1'")
        .run(mode === 'stale-task' ? 1 : 0);
      f.session.database.prepare("UPDATE tasks SET status='passed' WHERE id='t-2'").run();
      f.session.database.prepare("UPDATE runs SET status='paused', reason='infrastructure_error' WHERE id=?").run(f.runId);
      const failed = f.query('SELECT * FROM attempts WHERE id=?', claim.receipt.attempt.id);
      const task = f.query("SELECT * FROM tasks WHERE id='t-1'");
      expect(canRecoverFailedVerification(f.session, createSqliteAttemptAccess(f.session).getAttempt(f.projectId, claim.receipt.attempt.id))).toBe(mode !== 'stale-task');
      const recovered = mode === 'stopped' || mode === 'changed';
      const counters = f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
      const evidence: unknown[] = [];
      const stack = recoveryStack(f, { stopConfirmed: mode !== 'unknown',
        onPublish: value => evidence.push(value),
        ...(mode === 'stopped' ? {} : { verificationCodeDigests: ['ab'.repeat(32)] }) });
      await stack.startup.recover();
      await stack.startup.retry();
      expect(stack.startup.state(), String(stack.failure())).toMatchObject({ status: recovered ? 'complete' : 'blocked' });
      expect(f.query('SELECT * FROM attempts WHERE id=?', claim.receipt.attempt.id)).toEqual(failed);
      expect(f.query("SELECT * FROM tasks WHERE id='t-1'")).toEqual(task);
      expect(f.query("SELECT status FROM tasks WHERE id='t-2'")).toEqual({ status: 'passed' });
      expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: recovered || mode.startsWith('restart-released') ? 0 : 3 });
      expect(f.query('SELECT status FROM managed_workspaces')).toEqual({ status: recovered ? 'retained' : 'quarantined' });
      expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(counters);
      if (mode === 'changed') expect(evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ verificationRequiresRecheck: true, status: 'reconciled' }),
      ]));
    } finally { f.close(); }
  });
  it('recovers an unstarted claim before workspace preparation without taking over the previous writer', async () => {
    const f = await openBindingFixture({ secondTask: true });
    try {
      const old = f.claimTask('t-1');
      seedWorkspace(f, old.receipt);
      const evidenceRef = await publishJson(f, { fixture: 'previous writer stopped before runtime' });
      const a = old.receipt.attempt;
      expect(createSqliteAttemptLifecycleStore(f.session, { workspaceAuthority: f.authority, nowUtcMs: () => NOW })
        .apply({ projectId: f.projectId, attemptId: a.id, owner: a.owner, hostInstanceId: a.hostInstanceId,
          executionVersion: a.executionVersion, runId: f.runId, taskId: a.taskId, notificationId: 'old-unstarted',
          kind: 'preparation_failed', errorKind: 'configuration', evidenceRef }).disposition).toBe('applied');
      const before = f.query('SELECT * FROM managed_workspaces');
      expect(f.query('SELECT status,reason FROM runs WHERE id=?', f.runId))
        .toEqual({ status: 'paused', reason: 'preparation_failed' });
      // Seed the explicit continue decision before claiming the independent Task;
      // a preparation failure now correctly preserves a paused Run.
      f.session.database.prepare("UPDATE runs SET status='running',reason=NULL WHERE id=?").run(f.runId);
      const next = f.claimTask('t-2');
      const stack = recoveryStack(f);
      stack.startup.enter();
      await stack.startup.recover();
      expect(stack.startup.state(), String(stack.failure())).toEqual({ status: 'complete', reason: null });
      expect(f.query('SELECT * FROM managed_workspaces')).toEqual(before);
      expect(f.query('SELECT status FROM runs WHERE id=?', f.runId)).toEqual({ status: 'paused' });
      expect(f.query('SELECT status FROM attempts WHERE id=?', next.receipt.attempt.id)).toEqual({ status: 'interrupted' });
      expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: 0 });
      expect(f.query("SELECT status,code_attempts_used FROM tasks WHERE id='t-2'"))
        .toEqual({ status: 'pending', code_attempts_used: 0 });
      expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches'))
        .toEqual({ attempts_created: 2, runtime_starts: 0 });
    } finally { f.close(); }
  });
  it('[case:stopped-holder-recovery] verifies the surviving Git/worktree facts, pauses the Run and releases only the matching recovered holder', async () => {
    const f = await openBindingFixture({ secondTask: true });
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    seedStoppedSession(f, claim.receipt);
    const root = f.workspace.canonicalPath;
    writeFileSync(join(root, 'src/a.ts'), 'export const project = "A-progress";\n');
    writeFileSync(join(root, 'untracked-keep.txt'), 'must survive recovery\n');
    const progressHead = (() => {
      git(['add', 'src/a.ts'], root);
      git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
        'commit', '--quiet', '-m', 'committed progress before restart'], root);
      return git(['rev-parse', 'HEAD'], root).trim();
    })();
    // A valid passed Task and all historical events must remain untouched by recovery.
    f.session.database.prepare("UPDATE tasks SET status = 'passed' WHERE id = 't-2'").run();
    const before = f.query('SELECT COUNT(*) AS n FROM state_events') as { n: number };

    const stack = recoveryStack(f);
    stack.startup.enter();
    await stack.startup.recover();

    expect(stack.startup.state()).toEqual({ status: 'complete', reason: null });
    expect(f.query('SELECT status, reason FROM runs WHERE id = ?', f.runId))
      .toEqual({ status: 'paused', reason: 'restart_recovery' });
    expect(f.query('SELECT status, head_commit, code_digest FROM managed_workspaces'))
      .toMatchObject({ status: 'retained', head_commit: progressHead, code_digest: expect.any(String) });
    expect(f.query('SELECT status FROM attempts WHERE id = ?', claim.receipt.attempt.id))
      .toEqual({ status: 'interrupted' });
    expect(f.query('SELECT COUNT(*) AS n FROM attempts')).toEqual({ n: 1 });
    expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({ n: 0 });
    expect(f.query("SELECT status FROM tasks WHERE id = 't-2'")).toEqual({ status: 'passed' });
    expect((f.query('SELECT COUNT(*) AS n FROM state_events') as { n: number }).n).toBeGreaterThanOrEqual(before.n);
    expect(readFileSync(join(root, 'untracked-keep.txt'), 'utf8')).toBe('must survive recovery\n');
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('export const project = "A-progress";\n');
    expect(git(['rev-parse', 'HEAD'], root).trim()).toBe(progressHead);

    const diagnostic = f.query('SELECT diagnostic_ref FROM attempts WHERE id = ?', claim.receipt.attempt.id) as { diagnostic_ref: string };
    const artifact = await f.verifier.readVerifiedContent(f.projectId, diagnostic.diagnostic_ref);
    const evidence = JSON.parse(Buffer.from(artifact.content).toString()) as Record<string, any>;
    expect(evidence).toMatchObject({
      kind: 'work-recovery-reconciliation',
      status: 'reconciled',
      gaps: [],
      taskPassed: false,
      newAttemptCreated: false,
      workspace: { headCommit: progressHead, retainedUntrackedCount: 1 },
    });

    const events = f.query('SELECT COUNT(*) AS n FROM state_events') as { n: number };
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'complete', reason: null });
    expect(f.query('SELECT COUNT(*) AS n FROM state_events')).toEqual(events);
    expect(f.query('SELECT COUNT(*) AS n FROM attempts')).toEqual({ n: 1 });
  }, 30_000);

  it('quarantines a worktree whose registered branch no longer matches', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt, { branch: 'other-branch' });
    markRunning(f, claim.receipt);
    const stack = recoveryStack(f);
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    expect(f.query('SELECT status FROM runs WHERE id = ?', f.runId)).toEqual({ status: 'interrupted' });
    expect(f.query('SELECT status FROM managed_workspaces')).toEqual({ status: 'quarantined' });
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'")).toEqual({ n: 3 });
    expect(f.query('SELECT COUNT(*) AS n FROM attempts')).toEqual({ n: 1 });
    const evidence = await recoveryEvidence(f, claim.receipt.attempt.id);
    expect(evidence).toMatchObject({ status: 'quarantined' });
    expect(evidence.gaps).toEqual(expect.arrayContaining(['workspace_branch_mismatch']));
  }, 20_000);

  it('quarantines a missing canonical worktree and still preserves the lease holder', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt, { canonicalPath: join(f.box.root, 'missing-f006-worktree') });
    markRunning(f, claim.receipt);
    const stack = recoveryStack(f);
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'")).toEqual({ n: 3 });
    const evidence = await recoveryEvidence(f, claim.receipt.attempt.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining(['workspace_not_found', 'workspace_resource_mismatch']));
  }, 20_000);

  it('quarantines external HEAD drift instead of resetting to the prepared baseline', async () => {
    const f = await openBindingFixture();
    const root = f.workspace.canonicalPath;
    const claim = f.claimAndLaunch('t-1');
    const branch = git(['branch', '--show-current'], root).trim();
    const oldHead = git(['rev-parse', 'HEAD'], root).trim();
    const tree = git(['rev-parse', 'HEAD^{tree}'], root).trim();
    const unrelated = git(['-c', 'user.name=External', '-c', 'user.email=external@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'external unrelated history'], root).trim();
    git(['update-ref', `refs/heads/${branch}`, unrelated, oldHead], root);
    git(['reset', '--hard', unrelated], root);
    seedWorkspace(f, claim.receipt, { baseCommit: oldHead });
    markRunning(f, claim.receipt);
    const stack = recoveryStack(f);
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    expect(git(['rev-parse', 'HEAD'], root).trim()).toBe(unrelated);
    const evidence = await recoveryEvidence(f, claim.receipt.attempt.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining(['head_not_descended_from_base']));
  }, 20_000);

  it.each([true, false])('recovers an ended Session with incomplete recording only after process stop is verified: %s', async stopped => {
    const f = await openBindingFixture();
    try {
      const claim = f.claimAndLaunch('t-1').receipt;
      seedWorkspace(f, claim);
      markRunning(f, claim);
      seedStoppedSession(f, claim, { active: true });
      const db = f.session.database;
      const recordingGaps = JSON.stringify(['recording_required', 'terminal_watermark_unknown', 'recording_failed:aborted']);
      db.prepare("UPDATE sessions SET status='ended', ended_at=?, recording_gaps=? WHERE attempt_id=?")
        .run(NOW, recordingGaps, claim.attempt.id);
      const stack = recoveryStack(f, { stopConfirmed: stopped });
      await stack.startup.recover();
      expect(stack.startup.state().status).toBe(stopped ? 'complete' : 'blocked');
      expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases WHERE owner_id=?', claim.attempt.id))
        .toEqual({ n: stopped ? 0 : 3 });
      expect(f.query('SELECT status, recording_gaps FROM sessions WHERE attempt_id=?', claim.attempt.id))
        .toEqual({ status: 'ended', recording_gaps: recordingGaps });
      const evidence = await recoveryEvidence(f, claim.attempt.id);
      expect(evidence.taskPassed).toBe(false);
      if (stopped) expect(evidence.recording).toMatchObject({
        continuation: 'none',
        gaps: expect.arrayContaining(['session_stop_receipt_missing', 'recording_failed:aborted']),
      });
    } finally { f.close(); }
  }, 20_000);

  it('records a missing Recorder watermark as a gap and keeps the Run interrupted', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    const a = claim.receipt.attempt;
    f.session.database.prepare(`INSERT INTO sessions (id, created_at, updated_at, revision, project_id, attempt_id,
      parent_session_id, kind, title, purpose, runtime, adapter_version, provider_session_id, status,
      execution_stage, input_ref, result_ref, last_activity_at, started_at, ended_at, stopped_at, native_ref,
      recording_watermark, recording_gaps)
      VALUES (?, ?, ?, 1, ?, ?, NULL, 'work', NULL, 'work', 'fake', '1', NULL, 'started',
        'runtime', ?, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL)`)
      .run(`session-${a.id}`, NOW, NOW, f.projectId, a.id, a.inputRef, NOW, NOW);
    const stack = recoveryStack(f);
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    const evidence = await recoveryEvidence(f, a.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining(['recording_watermark_missing']));
    expect(evidence.recording).toMatchObject({ status: 'started', watermark: null });
  }, 20_000);

  it('quarantines a launched Attempt when the durable Session start receipt is missing', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    const stack = recoveryStack(f);
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'"))
      .toEqual({ n: 3 });
    const evidence = await recoveryEvidence(f, claim.receipt.attempt.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining(['session_start_receipt_missing']));
    expect(evidence.manualNextSteps).toHaveLength(2);
  }, 20_000);

  it('keeps native Session occupancy and impossible activity timestamps fenced', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    const a = claim.receipt.attempt;
    f.session.database.prepare(`INSERT INTO sessions (id, created_at, updated_at, revision, project_id, attempt_id,
      parent_session_id, kind, title, purpose, runtime, adapter_version, provider_session_id, status,
      execution_stage, input_ref, result_ref, last_activity_at, started_at, ended_at, stopped_at, native_ref,
      recording_watermark, recording_gaps)
      VALUES (?, ?, ?, 1, ?, ?, NULL, 'work', NULL, 'work', 'fake', '1', 'native-session', 'started',
        'runtime', ?, NULL, ?, ?, NULL, NULL, ?, 5, NULL)`)
      .run(`session-${a.id}`, NOW, NOW, f.projectId, a.id, a.inputRef, NOW + 1, NOW, null);
    const stack = recoveryStack(f);
    await stack.startup.recover();
    const evidence = await recoveryEvidence(f, a.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining([
      'native_session_occupancy', 'session_stop_receipt_missing', 'last_activity_in_future',
    ]));
    expect(evidence.runtime).toMatchObject({ sessionStatus: 'started', nativeSessionOccupied: true,
      stopReceipt: 'missing', lastActivityAtUtcMs: NOW + 1 });
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'"))
      .toEqual({ n: 3 });
  }, 20_000);

  it('quarantines an Attempt whose execution began without a durable launch receipt', async () => {
    const f = await openBindingFixture();
    const claim = f.claimTask('t-1');
    seedWorkspace(f, claim.receipt);
    f.session.database.prepare("UPDATE attempts SET status = 'executing', execution_stage = 'runtime', started_at = ? WHERE id = ?")
      .run(NOW, claim.receipt.attempt.id);
    const stack = recoveryStack(f);
    await stack.startup.recover();
    const evidence = await recoveryEvidence(f, claim.receipt.attempt.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining(['launch_receipt_missing']));
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'"))
      .toEqual({ n: 3 });
  }, 20_000);
  it.each(['stopped', 'unknown', 'changed', 'missing-evidence'])('settles only a proven unexecuted Task intent on explicit recovery: %s', async mode => {
    const f = await openBindingFixture();
    try {
      const claim = f.claimAndLaunch('t-1'), a = claim.receipt.attempt;
      seedWorkspace(f, claim.receipt); markRunning(f, claim.receipt); seedStoppedSession(f, claim.receipt);
      f.session.database.prepare("UPDATE attempts SET status='verifying',execution_stage='verification' WHERE id=?").run(a.id);
      f.session.database.prepare("UPDATE runs SET status='paused',reason='workspace_inspection_git_failed' WHERE id=?").run(f.runId);
      const root = f.workspace.canonicalPath;
      writeFileSync(join(root, 'src/a.ts'), 'export const repaired = true;\n');
      const b = f.workspace.binding;
      const baseline = { repositoryBindingId:b.id, repositoryBindingRevision:b.revision, repoIdentity:b.repoIdentity,
        canonicalPath:root, gitCommonDir:b.gitCommonDir, branch:git(['branch','--show-current'],root).trim(), baseCommit:git(['rev-parse','HEAD'],root).trim() };
      const original = await createWorkspaceInspector({authorizedRoots:[f.box.root],confirmProcessIdentity:confirm}).inspect(baseline);
      const codeDigest = verificationCodeIdentity(original).codeDigest;
      const operationId = randomUUID();
      const ref = await publishGitCommitInspection(f.publisher, f.projectId, operationId, original);
      const verification = createSqliteVerificationStore(f.session);
      verification.createVerificationBatch({ batchId:'pending-intent-check', projectId:f.projectId,featureId:f.featureId,
        runId:f.runId,taskId:a.taskId,attemptId:a.id,executionVersion:a.executionVersion,operation:'TaskVerification.local',
        codeDigest,policyDigest:a.inputSnapshot.approval!.checkPolicyDigest,environmentSummary:{},checkSnapshot:[{checkKey:'optional',scope:'task',kind:'command',argv:['/usr/bin/true'],cwdRef:null,environmentRef:null,timeout:1000,required:false,requirementRefs:[]}],
        selection:{schemaVersion:1,mode:'candidates',reason:'test',selectedCheckKeys:[]},startedAtUtcMs:NOW });
      f.session.database.prepare("UPDATE verification_batches SET status='passed',ended_at=started_at WHERE id='pending-intent-check'").run();
      git(['add','src/a.ts'],root);
      const operations = createSqliteGitOperationStore(f.session,{nowUtcMs:()=>NOW});
      operations.registerGitOperation({operationId,projectId:f.projectId,featureId:f.featureId,runId:f.runId,attemptId:a.id,
        executionVersion:a.executionVersion,operationType:'task_commit',repositoryBindingId:b.id,repoIdentity:b.repoIdentity,
        worktreePath:root,expectedHead:baseline.baseCommit,candidateTree:git(['write-tree'],root).trim(),codeDigest,
        verificationRefs:[{kind:'verification_batch',id:'pending-intent-check',digest:codeDigest},...(mode==='missing-evidence'?[]:[ref])],
        approvalRefs:[],message:'verified task',gitIdentity:{name:'User',email:'user@example.test',confirmed:true},
        deliveryPolicyDigest:'b'.repeat(64),runtimeSource:null,ownerId:a.owner,hostInstanceId:a.hostInstanceId,
        expectedFeatureRevision:(f.query('SELECT revision FROM features WHERE id=?',f.featureId) as {revision:number}).revision});
      if(mode==='changed')writeFileSync(join(root,'src/a.ts'),'changed after verified source\n');
      const stack=recoveryStack(f,{stopConfirmed:mode!=='unknown'});
      await stack.startup.recover();
      expect(operations.getGitOperation(f.projectId,operationId).status).toBe('pending');
      const sources=createSqliteWorkStartupRecoveryStore(f.session).loadRunReceiptBacklogSources!(f.projectId,'run',f.runId);
      const counters=f.query('SELECT attempts_created,runtime_starts FROM execution_batches');
      const outcome=await stack.reconciler.resolve(sources[0]!);
      expect(outcome.status,JSON.stringify(outcome)).toBe(mode==='stopped'?'reconciled':'quarantined');
      const operation=operations.getGitOperation(f.projectId,operationId);
      expect(operation.status).toBe(mode==='stopped'?'failed':'pending');
      if(mode==='stopped'){
        expect(operation.reasonCode).toBe('commit_not_observed');
        expect((await recoveryEvidence(f,a.id)).verificationRequiresRecheck).toBe(true);
        expect(f.query("SELECT status FROM tasks WHERE id='t-1'")).toEqual({status:'pending'});
        expect(f.query('SELECT COUNT(*) AS n FROM workspace_leases')).toEqual({n:0});
      }
      expect(git(['rev-parse','HEAD'],root).trim()).toBe(baseline.baseCommit);
      expect(f.query('SELECT attempts_created,runtime_starts FROM execution_batches')).toEqual(counters);
    } finally {f.close();}
  }, 60000);

  it.each(['executed', 'not_executed'] as const)('[case:missing-original-git-evidence-%s] diagnoses pending Git intents without original verification artifacts and retains isolation', async execution => {
    const f = await openBindingFixture();
    const root = f.workspace.canonicalPath;
    const claim = f.claimAndLaunch('t-1');
    markRunning(f, claim.receipt);
    seedStoppedSession(f, claim.receipt);
    const operationId = randomUUID();
    const message = `Feature delivery\n\nShipLoop-Operation: ${operationId}\n`;
    writeFileSync(join(root, 'src/a.ts'), 'export const project = "pending-commit";\n');
    git(['add', 'src/a.ts'], root);
    if (execution === 'executed') git(['-c', 'user.name=Pending', '-c', 'user.email=pending@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '--cleanup=verbatim', '-m', message], root);
    const actualCommit = git(['rev-parse', 'HEAD'], root).trim();
    const expectedHead = execution === 'executed' ? git(['rev-parse', 'HEAD^'], root).trim() : actualCommit;
    const candidateTree = git(['write-tree'], root).trim();
    seedWorkspace(f, claim.receipt, { baseCommit: expectedHead });
    const b = f.workspace.binding, a = claim.receipt.attempt;
    const feature = f.query('SELECT revision FROM features WHERE id = ?', f.featureId) as { revision: number };
    createSqliteGitOperationStore(f.session, { nowUtcMs: () => NOW }).registerGitOperation({
      operationId, projectId: f.projectId, featureId: f.featureId, runId: a.runId, attemptId: a.id,
      executionVersion: a.executionVersion, operationType: 'feature_final_commit', repositoryBindingId: b.id,
      repoIdentity: b.repoIdentity, worktreePath: root, expectedHead, candidateTree, codeDigest: 'a'.repeat(64),
      verificationRefs: [], approvalRefs: [], message: 'Feature delivery',
      gitIdentity: { name: 'Pending', email: 'pending@example.invalid', confirmed: true },
      deliveryPolicyDigest: 'b'.repeat(64), runtimeSource: null, ownerId: a.owner,
      hostInstanceId: a.hostInstanceId, expectedFeatureRevision: feature.revision,
    });
    const stack = recoveryStack(f);
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    expect(git(['rev-parse', 'HEAD'], root).trim()).toBe(actualCommit);
    expect(f.query('SELECT status, actual_commit FROM git_operations WHERE id = ?', operationId))
      .toEqual({ status: 'pending', actual_commit: null });
    const evidence = await recoveryEvidence(f, a.id);
    expect(evidence.gitOperations).toEqual([{ operationId, outcome: execution === 'executed' ? 'unknown' : 'not_executed',
      actualCommit: execution === 'executed' ? actualCommit : null, actualTree: execution === 'executed' ? candidateTree : null,
      reasonCode: execution === 'executed' ? 'verification_evidence_missing' : 'commit_not_observed' }]);
    expect(evidence.gaps).toContain('git_verification_evidence_missing');
  }, 20_000);

  it('records native archive format metadata as read-only facts without opening the archive', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    seedStoppedSession(f, claim.receipt, {
      providerSessionId: 'native-session',
      nativeRef: JSON.stringify({ schemaVersion: 1, storageKind: 'sqlite', formatVersion: '1.2.0' }),
    });
    const a = claim.receipt.attempt;
    const stack = recoveryStack(f);
    await stack.startup.recover();
    expect(stack.startup.state()).toEqual({ status: 'complete', reason: null });
    const evidence = await recoveryEvidence(f, a.id);
    expect(evidence.native).toEqual({
      sessionStorageKind: 'sqlite', sessionFormatVersion: '1.2.0', sourceArchiveRef: null,
      sourceDigest: null, sourceVerified: false, singleWriter: 'confirmed_stopped', opened: false,
    });
    expect(evidence.recording).toMatchObject({ status: 'stopped', watermark: 5 });
  }, 20_000);

  it('[case:post-stop-content-drift] rejects workspace drift after stop verification and preserves the holder', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    seedStoppedSession(f, claim.receipt);
    const root = f.workspace.canonicalPath;
    const original = readFileSync(join(root, 'src/a.ts'), 'utf8');
    const stack = recoveryStack(f, {
      onFinalize: () => writeFileSync(join(root, 'src/a.ts'), `${original}external drift\n`),
    });

    await stack.startup.recover();

    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    expect(f.query('SELECT status FROM managed_workspaces')).toEqual({ status: 'quarantined' });
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'")).toEqual({ n: 3 });
    expect(f.query('SELECT COUNT(*) AS n FROM attempts')).toEqual({ n: 1 });
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe(`${original}external drift\n`);
    const evidence = await recoveryEvidence(f, claim.receipt.attempt.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining(['workspace_changed_during_recovery']));
    expect(evidence.taskPassed).toBe(false);
    expect(evidence.newAttemptCreated).toBe(false);
  }, 20_000);

  it('[case:post-publish-content-drift] quarantines drift introduced while publishing evidence', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    seedStoppedSession(f, claim.receipt);
    const root = f.workspace.canonicalPath;
    const original = readFileSync(join(root, 'src/a.ts'), 'utf8');
    let published = false;
    const stack = recoveryStack(f, {
      onPublish: (evidence) => {
        if (!published && (evidence as { kind?: unknown }).kind === 'work-recovery-reconciliation') {
          published = true;
          writeFileSync(join(root, 'src/a.ts'), `${original}publish drift\n`);
        }
      },
    });

    await stack.startup.recover();

    expect(stack.startup.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    expect(f.query('SELECT status FROM managed_workspaces')).toEqual({ status: 'quarantined' });
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'")).toEqual({ n: 3 });
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe(`${original}publish drift\n`);
    const evidence = await recoveryEvidence(f, claim.receipt.attempt.id);
    expect(evidence.gaps).toEqual(expect.arrayContaining(['workspace_changed_during_recovery']));
    expect(evidence.newAttemptCreated).toBe(false);
  }, 20_000);

  it('marks a pending Artifact reference as an unresolved gap during repeated reconciliation', async () => {
    const f = await openBindingFixture();
    const claim = f.claimAndLaunch('t-1');
    seedWorkspace(f, claim.receipt);
    markRunning(f, claim.receipt);
    // F-005 records the stopped observation but deliberately leaves workspace reconciliation pending.
    const f005 = createWorkStartupRecovery({
      store: createSqliteWorkStartupRecoveryStore(f.session, { nowUtcMs: () => NOW }),
      process: { recoverStop: async () => ({ confirmed: true }) },
      publishEvidence: (_projectId, evidence) => publishJson(f, evidence),
      nowUtcMs: () => NOW,
    });
    await f005.recover();
    expect(f005.state()).toEqual({ status: 'blocked', reason: 'workspace_reconciliation_required' });
    const pending = await f.artifacts.registerArtifact({ projectId: f.projectId, kind: 'diagnostic',
      mediaType: 'application/json', expectedHash: 'd'.repeat(64), locator: 'diagnostics/pending-f006.json' });
    f.session.database.prepare('UPDATE attempts SET diagnostic_ref = ? WHERE id = ?').run(pending.id, claim.receipt.attempt.id);
    const direct = recoveryStack(f);
    const result = await direct.reconciler.reconcile(recordedEvidence(f));
    expect(result.status).toBe('quarantined');
    expect(result.gaps).toEqual(expect.arrayContaining(['artifact_not_ready']));
    expect(f.query('SELECT COUNT(*) AS n FROM attempts')).toEqual({ n: 1 });
    expect(f.query("SELECT COUNT(*) AS n FROM workspace_leases WHERE state = 'quarantined'")).toEqual({ n: 3 });
  }, 20_000);
});
