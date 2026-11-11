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
import { createSqliteFeatureCloseoutStopVerifier } from './sqlite/feature-closeout-stop.js';
import { autoPushVerifiedCommit } from './sqlite/auto-push.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import type { assembleFeatureCloseout } from './feature-closeout.js';

type Options = Parameters<typeof assembleFeatureCloseout>[0] & { planner: FinalizationRetryPlanner };
type Ref = { projectId: string; runId: string };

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
      const held = transact('Finalization.lease', () => resources.listOwnerInTransaction(ref.projectId, owner));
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
        verification, artifacts, verifier, nowMs: now }).execute({ ...ref, signal });
    });
  }

  async function complete(ref: Ref) {
    return guarded(ref, async (signal, assertCurrent, assertLease) => {
      const inspector = await options.inspectorFor(ref.projectId);
      const git = createFinalizationGitDelivery({ operations, inspector,
        driver: options.driverFor(ref.projectId, signal), lock: options.lock, publisher: options.publisher,
        artifacts, nowMs: now, transact: callback => transact('Finalization.git', () => callback()),
        readFeatureRevision: (projectId, featureId) => transact('Finalization.feature', tx => tx.getFeaturePlan(projectId, featureId).feature.revision),
      });
      const fence = (request: FinalizationCommitRequest) => ({ ...request, assertCurrent: () => {
        assertCurrent(); request.assertCurrent?.();
      } });
      const completion = createFinalizationCompletionService({ facts, planner: options.planner, atomic: scopedAtomic, attempts,
        delivery: { readOperation: git.readOperation,
          verifyOperation: (request, id) => git.verifyOperation(fence(request), id),
          reconcile: (request, id) => git.reconcile(fence(request), id),
          commit: request => git.commit(fence(request)) },
        readDeliveryConfig: (projectId, featureId) => {
          const policy = settings(projectId).policies.deliveryPolicy?.value;
          const resolved = resolveDeliveryPolicyForUse(policy);
          return resolved.status === 'ready' ? { message: `Feature ${featureId}: verified delivery`,
            gitIdentity: resolved.policy.gitIdentity, deliveryPolicyDigest: computeDeliveryPolicyDigest(policy) } : null;
        }, nowMs: now,
      });
      const result = await completion.execute({ ...ref, signal });
      if (['completed', 'no_change', 'already_completed'].includes(result.status) && result.commit.operationId) {
        const policy = resolveDeliveryPolicyForUse(settings(ref.projectId).policies.deliveryPolicy?.value);
        if (policy.status === 'ready') {
          const context = facts.readFacts({ projectId: ref.projectId, targetKind: 'run', targetId: ref.runId });
          const operation = operations.getGitOperation(ref.projectId, result.commit.operationId);
          if (context.workspace && operation.actualCommit) {
            const baseline = { repositoryBindingId: context.workspace.repositoryBindingId,
              repositoryBindingRevision: context.workspace.repositoryBindingRevision, repoIdentity: context.workspace.repoIdentity,
              canonicalPath: context.workspace.canonicalPath, gitCommonDir: context.workspace.gitCommonDir,
              branch: context.workspace.branch, baseCommit: context.workspace.baseCommit };
            await autoPushVerifiedCommit({ session, projectId: ref.projectId, runId: ref.runId,
              operationId: result.commit.operationId, boundary: 'feature', branch: baseline.branch,
              commit: operation.actualCommit, policy: policy.policy,
              driver: options.driverFor(ref.projectId, signal).open(baseline, assertLease),
              assertCurrent: assertLease });
          }
        }
      }
      return result;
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
