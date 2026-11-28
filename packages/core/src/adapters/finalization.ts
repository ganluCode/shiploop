import { createHash } from 'node:crypto';
import { createFinalizationExecutionService } from '../application/finalization-execution.js';
import { createFinalizationCompletionService } from '../application/finalization-completion.js';
import { createNodeFinalizationVerifier } from '../application/finalization-node-verifier.js';
import { createFinalizationGitDelivery } from '../application/finalization-git-delivery.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { mergeEffectiveSettings } from '../application/effective-settings.js';
import type { FinalizationRetryPlanner } from '../application/finalization-retry.js';
import type { FinalizationCommitRequest } from '../ports/finalization-completion.js';
import type { FinalizationExecutionResult } from '../ports/finalization-execution.js';
import { isFinalizationOnlyRun } from '../ports/finalization-execution.js';
import { computeDeliveryPolicyDigest, resolveDeliveryPolicyForUse } from '../ports/delivery-policy.js';
import { deriveFeatureDispatchResourceSet } from '../ports/feature-resources.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';
import { createSqliteAtomicCommandStore } from './sqlite/atomic-commands.js';
import { createSqliteAttemptAccess } from './sqlite/attempt-store.js';
import { createSqliteExecutionResumeFactsReader } from './sqlite/execution-resume.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { createSqliteGitOperationStore } from './sqlite/git-operations.js';
import { createSqliteFeatureResourceAccess } from './sqlite/feature-resources.js';
import { createSqliteFeatureCloseoutContext } from './sqlite/feature-closeout-context.js';
import { recordFinalizationCloseoutObservation } from './sqlite/finalization-closeout-observation.js';
import { createSqliteFeatureCloseoutStopVerifier } from './sqlite/feature-closeout-stop.js';
import { autoPushVerifiedCommit } from './sqlite/auto-push.js';
import { stableStringify } from '../ports/feature-plan.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import type { assembleFeatureCloseout } from './feature-closeout.js';
import { recoverHistoricalCloseoutDispatch } from './finalization-dispatch-recovery.js';

type Options = Parameters<typeof assembleFeatureCloseout>[0] & { planner: FinalizationRetryPlanner };
type Ref = { projectId: string; runId: string };

/** Called only under the Host startup writer fence, before scheduling is enabled. */
export async function recoverStoppedFinalizationResources(options: Pick<Options,
  'session' | 'resources' | 'artifacts' | 'files' | 'processes' | 'nowUtcMs'>
  & Partial<Pick<Options, 'inspectorFor' | 'publisher'>> & {
    recoverTerminalWorkspace?: (request: {projectId:string;featureId:string;historicalRunId:string;workKey:string}) => Promise<boolean>;
  }): Promise<number> {
  const { session } = options, db = session.database;
  const atomic = createSqliteAtomicCommandStore(session, { nowUtcMs: options.nowUtcMs });
  const resources = createSqliteFeatureResourceAccess(session, { nowUtcMs: options.nowUtcMs });
  const contexts = createSqliteFeatureCloseoutContext(session, options);
  const artifacts = createArtifactVerifier({ artifacts: options.artifacts, files: options.files, limits: { maxReadBytes: 16_000_000 } });
  // Recover historical closeout claims before the generic startup fence can block scheduling.
  if (options.inspectorFor && options.publisher) {
    const pending = db.prepare(`SELECT project_id,id FROM runs WHERE status IN ('queued','running')
      AND json_extract(input_snapshot,'$.finalization.kind')='finalization-only' LIMIT 129`).all() as { project_id: string; id: string }[];
    if (pending.length > 128) throw new Error('finalization_recovery_limit');
    for (const run of pending) {
      const control = atomic.transact('Finalization.recovery.control', tx => tx.getExecutionRun(run.project_id, run.id));
      const scope = control.inputSnapshot.finalization as { historicalRunId: string };
      await options.recoverTerminalWorkspace?.({ projectId: control.projectId, featureId: control.featureId,
        historicalRunId: scope.historicalRunId, workKey: control.workKey });
      const context = contexts.read(run.project_id, run.id);
      await recoverHistoricalCloseoutDispatch({ ...options, inspectorFor: options.inspectorFor, publisher: options.publisher }, context, artifacts, tx => {
        const current = tx ? contexts.readInTransaction(tx, run.project_id, run.id) : contexts.read(run.project_id, run.id);
        if (current.key.inputDigest !== context.key.inputDigest) throw new Error('closeout_recovery_changed');
      });
    }
  }
  const rows = db.prepare(`SELECT DISTINCT l.project_id,l.owner_id,l.owner_version,r.id run_id
    FROM feature_resource_leases l JOIN runs r ON r.project_id=l.project_id
      AND l.resource_key='project:'||r.project_id||':worktree:'||r.feature_id
    WHERE l.owner_id LIKE 'finalization-%' AND l.state IN ('held','quarantined')
      AND r.status IN ('queued','running') AND json_extract(r.input_snapshot,'$.finalization.kind')='finalization-only'
    LIMIT 129`).all() as { project_id: string; owner_id: string; owner_version: number; run_id: string }[];
  if (rows.length > 128) throw new Error('finalization_recovery_limit');
  let recovered = 0;
  for (const row of rows) {
    const context = contexts.read(row.project_id, row.run_id);
    const owner = { ownerId: row.owner_id, ownerVersion: row.owner_version };
    const read = () => session.transactWrite('Finalization.recovery.read', () => resources.listOwnerInTransaction(row.project_id, owner));
    const before = stableStringify(read());
    const expected = deriveFeatureDispatchResourceSet({ projectId: row.project_id,
      featureId: context.key.featureId, purpose: 'code', batch: context.batch });
    const held = read().filter(lease => lease.state !== 'released');
    if (held.length !== expected.resources.length || expected.resources.some(resource => !held.some(lease =>
      stableStringify(lease.resource) === stableStringify(resource)))
      || db.prepare("SELECT id FROM git_operations WHERE project_id=? AND worktree_path=? AND status='pending' LIMIT 1")
        .get(row.project_id, context.workspace.canonicalPath)) throw new Error('finalization_recovery_identity_unconfirmed');
    const assertCurrent = () => {
      if (stableStringify(read()) !== before || contexts.read(row.project_id, row.run_id).key.inputDigest !== context.key.inputDigest)
        throw new Error('finalization_recovery_changed');
    };
    const stop = createSqliteFeatureCloseoutStopVerifier({ session, key: context.key,
      token: { signal: new AbortController().signal }, assertLease: assertCurrent, artifacts, processes: options.processes });
    const anchor = context.anchor;
    if (!await stop.verify(options.resources.read({ projectId: row.project_id, attemptId: anchor.id,
      owner: anchor.owner, hostInstanceId: anchor.hostInstanceId, executionVersion: anchor.executionVersion })))
      throw new Error('finalization_recovery_stop_unconfirmed');
    atomic.transact('Finalization.recovery.release', tx => {
      if (stableStringify(resources.listOwnerInTransaction(row.project_id, owner)) !== before
        || contexts.readInTransaction(tx, row.project_id, row.run_id).key.inputDigest !== context.key.inputDigest)
        throw new Error('finalization_recovery_changed');
      resources.releaseOwnerAfterStopInTransaction(row.project_id, owner);
    });
    recovered += 1;
  }
  return recovered;
}

/** Default, model-free retry-final consumer. Historical Attempts are evidence only. */
export function assembleFinalization(options: Options) {
  const { session } = options;
  const now = options.nowUtcMs ?? Date.now;
  const atomic = createSqliteAtomicCommandStore(session, { nowUtcMs: now });
  let transaction: CommandTransaction | undefined;
  function transact<T>(operation: string, callback: (tx: CommandTransaction) => T): T {
    if (transaction) return callback(transaction);
    return atomic.transact(operation, tx => {
      transaction = tx;
      try { return callback(tx); } finally { transaction = undefined; }
    });
  }
  const scopedAtomic = { ...atomic, transact };
  const attempts = createSqliteAttemptAccess(session);
  const facts = createSqliteExecutionResumeFactsReader(session, { nowUtcMs: now });
  const verification = createSqliteVerificationStore(session, { nowUtcMs: now });
  const operations = createSqliteGitOperationStore(session, { nowUtcMs: now });
  const resources = createSqliteFeatureResourceAccess(session, { nowUtcMs: now });
  const contexts = createSqliteFeatureCloseoutContext(session, { resources: options.resources, nowUtcMs: now });
  const artifacts = createArtifactVerifier({ artifacts: options.artifacts, files: options.files, limits: { maxReadBytes: 16_000_000 } });
  const reader = createBaselineWorkspaceReader();
  const shutdown = new AbortController();
  const pending = new Map<string, Promise<unknown>>();
  const readContext = (ref: Ref) => transaction
    ? contexts.readInTransaction(transaction, ref.projectId, ref.runId) : contexts.read(ref.projectId, ref.runId);

  function settings(projectId: string) {
    return transact('Finalization.settings', tx => {
      const global = tx.getGlobalSettingsOrNull(), project = tx.getProjectSettingsOrNull(projectId);
      return mergeEffectiveSettings({ global: global && { scopeRevision: global.revision, payload: global.payload },
        project: project && { scopeRevision: project.revision, payload: project.payload } });
    });
  }

  async function guarded<T>(ref: Ref, callback: (signal: AbortSignal, assertCurrent: () => void, assertLease: () => void) => Promise<T>): Promise<T> {
    shutdown.signal.throwIfAborted();
    const context = readContext(ref);
    if (!isFinalizationOnlyRun(context.run)) throw new Error('not_finalization_run');
    await recoverHistoricalCloseoutDispatch(options, context, artifacts, tx => {
      const current = tx ? contexts.readInTransaction(tx, ref.projectId, ref.runId) : readContext(ref);
      if (current.key.inputDigest !== context.key.inputDigest) throw new Error('closeout_recovery_changed');
    });
    const owner = { ownerId: `finalization-${createHash('sha256').update(JSON.stringify([options.hostInstanceId, ref.runId])).digest('hex')}`,
      ownerVersion: context.run.revision };
    const resourceSet = deriveFeatureDispatchResourceSet({ ...ref, featureId: context.key.featureId,
      purpose: 'code', batch: context.batch });
    transact('Finalization.acquire', tx => {
      contexts.readInTransaction(tx, ref.projectId, ref.runId);
      resources.acquireInTransaction({ resourceSet, owner, leaseUntilUtcMs: now() + 60000 });
    });
    const abort = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, abort.signal]);
    const token = { signal: abort.signal };
    const assertLease = () => {
      abort.signal.throwIfAborted();
      const held = transact('Finalization.lease', () => resources.listOwnerInTransaction(ref.projectId, owner))
        .filter(lease => lease.state !== 'released');
      if (held.length !== resourceSet.resources.length || held.some(lease => lease.state !== 'held' || lease.leaseUntilUtcMs <= now())) {
        throw new Error('finalization_lease_lost');
      }
    };
    const assertCurrent = () => { signal.throwIfAborted(); assertLease(); readContext(ref); };
    const stop = createSqliteFeatureCloseoutStopVerifier({ session, key: context.key, token,
      assertLease, artifacts, processes: options.processes });
    const identity = { projectId: ref.projectId, attemptId: context.anchor.id, owner: context.anchor.owner,
      hostInstanceId: context.anchor.hostInstanceId, executionVersion: context.anchor.executionVersion };
    const confirmStopped = () => stop.verify(options.resources.read(identity));
    const timer = setInterval(() => {
      try {
        const renewed = session.transactWrite('Finalization.renew', () => resources.renewOwnerInTransaction(ref.projectId, owner, now() + 60000));
        if (renewed.some(lease => lease.state !== 'held')) abort.abort();
      } catch { abort.abort(); }
    }, 15000);
    timer.unref();
    try {
      if (!await confirmStopped()) throw new Error('finalization_stop_unconfirmed');
      assertCurrent();
      return await callback(signal, assertCurrent, assertLease);
    } finally {
      clearInterval(timer);
      // An exception or cancellation is never proof that descendants have stopped.
      const stopped = await confirmStopped();
      session.transactWrite('Finalization.release', () => {
        if (stopped) resources.releaseOwnerAfterStopInTransaction(ref.projectId, owner);
        else resources.quarantineOwnerInTransaction(ref.projectId, owner, { code: 'lease_expired_unverified' });
      });
      abort.abort();
    }
  }

  async function execute(ref: Ref): Promise<FinalizationExecutionResult> {
    return guarded(ref, async (signal, assertCurrent) => {
      const context = readContext(ref);
      const verifier = createNodeFinalizationVerifier({ atomic: scopedAtomic, attempts, verification,
        artifacts: options.artifacts, files: options.files, processes: options.processes,
        stopControl: options.stopControl, nowUtcMs: now,
        confirmProcessIdentity: process => { assertCurrent(); return options.confirmProcessIdentity(ref.projectId, process); },
        readPolicy: () => { assertCurrent(); return settings(ref.projectId).policies.verification?.value; },
        resolveCwd: async cwdRef => {
          assertCurrent();
          const cwd = await reader.resolveContainedCwd(context.workspace.canonicalPath, cwdRef);
          if (cwd.status !== 'inside') throw new Error('finalization_cwd_unavailable');
          return cwd.canonicalPath;
        },
        resolveEnvironment: environmentRef => {
          if (environmentRef !== null) throw new Error('finalization_environment_unavailable');
          return {};
        },
        resolveFeatureAnchor: () => ({ taskId: context.anchor.taskId, attemptId: context.anchor.id,
          runId: context.anchor.runId, executionVersion: context.anchor.executionVersion }),
      });
      return createFinalizationExecutionService({ facts, planner: options.planner, atomic: scopedAtomic,
        evidenceSources: {
          task(taskId,attemptId) {
            assertCurrent();
            const proof=context.proofs.find(item=>item.taskId===taskId&&item.attemptId===attemptId);
            if(!proof) return null;
            const attempt=attempts.getAttempt(ref.projectId,proof.attemptId);
            return {runId:attempt.runId,attemptId:attempt.id,executionVersion:attempt.executionVersion};
          },
          feature() { assertCurrent(); return {runId:context.anchor.runId,attemptId:context.anchor.id,executionVersion:context.anchor.executionVersion}; },
        },
        verification, artifacts, verifier, nowMs: now }).execute({ ...ref, signal });
    });
  }

  async function complete(ref: Ref) {
    return guarded(ref, async (signal, assertCurrent) => {
      const inspector = await options.inspectorFor(ref.projectId);
      const git = createFinalizationGitDelivery({ operations, inspector,
        driver: options.driverFor(ref.projectId, signal), lock: options.lock, publisher: options.publisher,
        artifacts, nowMs: now, transact: callback => transact('Finalization.git', () => callback()),
        readFeatureRevision: (projectId, featureId) => transact('Finalization.feature', tx => tx.getFeaturePlan(projectId, featureId).feature.revision),
      });
      const fence = (request: FinalizationCommitRequest) => ({ ...request, assertCurrent: () => {
        assertCurrent(); request.assertCurrent?.();
      } });
      const context = readContext(ref);
      const completion = createFinalizationCompletionService({ facts, planner: options.planner, atomic: scopedAtomic, attempts,
        onResult: value => recordFinalizationCloseoutObservation(session, value, context.anchor.id),
        delivery: { readOperation: git.readOperation,
          verifyOperation: (request, id) => git.verifyOperation(fence(request), id),
          reconcile: (request, id) => git.reconcile(fence(request), id),
          commit: request => git.commit(fence(request)) },
        async confirmDelivery(operationId, assertAuthority) {
          const assertPushCurrent = () => { assertCurrent(); assertAuthority(); };
          assertPushCurrent();
          const configured = settings(ref.projectId).policies.deliveryPolicy?.value;
          const policy = resolveDeliveryPolicyForUse(configured);
          if (policy.status !== 'ready') throw new Error('finalization_delivery_policy_changed');
          if (policy.policy.auto_push !== true) return;
          const context = facts.readFacts({ projectId: ref.projectId, targetKind: 'run', targetId: ref.runId });
          const operation = operations.getGitOperation(ref.projectId, operationId);
          if (!context.workspace || !operation.actualCommit
            || operation.intent.deliveryPolicyDigest !== computeDeliveryPolicyDigest(configured)) {
            throw new Error('finalization_push_identity_changed');
          }
          const workspace = context.workspace;
          const baseline = { repositoryBindingId: workspace.repositoryBindingId,
            repositoryBindingRevision: workspace.repositoryBindingRevision, repoIdentity: workspace.repoIdentity,
            canonicalPath: workspace.canonicalPath, gitCommonDir: workspace.gitCommonDir,
            branch: workspace.branch, baseCommit: workspace.baseCommit };
          await autoPushVerifiedCommit({ session, projectId: ref.projectId, runId: operation.intent.runId,
            operationId, boundary: 'feature', branch: baseline.branch, commit: operation.actualCommit,
            policy: policy.policy, driver: options.driverFor(ref.projectId, signal).open(baseline, assertPushCurrent),
            assertCurrent: assertPushCurrent });
        },
        readDeliveryConfig: (projectId, featureId) => {
          const policy = settings(projectId).policies.deliveryPolicy?.value;
          const resolved = resolveDeliveryPolicyForUse(policy);
          return resolved.status === 'ready' ? { message: `Feature ${featureId}: verified delivery`,
            gitIdentity: resolved.policy.gitIdentity, deliveryPolicyDigest: computeDeliveryPolicyDigest(policy) } : null;
        }, nowMs: now,
      });
      return completion.execute({ ...ref, signal });
    });
  }

  function once<T>(stage: string, ref: Ref, run: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([stage, ref.projectId, ref.runId]);
    let value = pending.get(key);
    if (!value) { value = run().finally(() => pending.delete(key)); pending.set(key, value); }
    return value as Promise<T>;
  }
  return {
    execution: { execute: (ref: Ref) => once('checks', ref, () => execute(ref)) },
    completion: { execute: (ref: Ref) => once('delivery', ref, () => complete(ref)) },
    async close() { shutdown.abort(); await Promise.allSettled([...pending.values()]); },
  };
}
