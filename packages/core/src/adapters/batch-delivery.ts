import { selectTrustedGitAdapters } from './fs/git-adapter-selection.js';
import type { TrustedGitAdapters } from './fs/git-adapter-selection.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createBatchLeafFinalizationService } from '../application/batch-leaf-finalization.js';
import type { BatchFinalizationCandidate, BatchFinalizationLeafEvidence, BatchFinalizationRunRequest } from '../application/batch-leaf-finalization.js';
import { createPhaseDeliveryApprovalService, computePhaseDeliveryDagDigest, enumeratePhaseDeliveryLeaves } from '../application/phase-delivery-approval.js';
import { createDeterministicIntegrationService } from '../application/deterministic-integration.js';
import { createGitIntegrationReconciliationService } from '../application/git-integration-reconciliation.js';
import { createIntegrationVerificationService } from '../application/integration-verification.js';
import { verifyStoredVerificationOutputs } from '../application/verification-output-evidence.js';
import type { ArtifactPublisher } from '../application/artifact-publish.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { CommandProcessPort } from '../ports/command-process.js';
import type { GitPublicMetadataLock } from '../ports/git-public-metadata-lock.js';
import { normalizeFeatureResourceSet } from '../ports/feature-resources.js';
import { createIntegrationExecutionPlan, computeCoveredInputDigest } from '../ports/integration-execution-plan.js';
import type { IntegrationExecutionObservation } from '../ports/git-integration-journal.js';
import { existingRunBudgetAllowsIntegration } from '../application/integration-budget.js';
import { assertIntegrationResourceFence } from '../application/integration-resource-fence.js';
import { createSqliteBatchDeliveryContext, batchDeliveryFailure as fail, batchDeliveryHash as hash } from './sqlite/batch-delivery-context.js';
import { createSqliteBatchFinalizationCandidateStore } from './sqlite/batch-finalization-candidate-store.js';
import { createSqlitePhaseDeliveryApprovalStore } from './sqlite/phase-delivery-approval-store.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { createSqliteGitIntegrationJournal } from './sqlite/git-integration-journal.js';
import { createSqliteFeatureResourceAccess } from './sqlite/feature-resources.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import { createIntegrationGitRecoveryReader } from './fs/recovery-git-reader.js';
import { createPassiveStopCensus, observeCommandProcessStopped } from './process/command-process.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import { prepareIntegrationDependencies } from './fs/integration-dependencies.js';
import { createNodeIntegrationVerificationExecutor } from './integration-verification.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import type { PhaseDeliveryApprovalRequest, PhaseDeliveryApprovalSnapshot } from '../application/phase-delivery-approval.js';
import { StorageError } from '../ports/errors.js';
import { createBatchRepairAuthorization } from './batch-repair-authorization.js';
import type { RuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';
import { createBatchRepairExecution } from './batch-repair-execution.js';
import { createBatchReverification } from './batch-reverification.js';
import type { ProductionGitAgentRuntimeFactory } from '../ports/git-agent-production.js';

/** Default production leaf delivery: real Git and checks, no new coding Run or model. */
export function assembleBatchDelivery(options: {
  gitAdapters?: TrustedGitAdapters;
  session: SqliteStorageSession; dataRoot: string; artifacts: ArtifactStore; files: ArtifactFileStore;
  publisher: ArtifactPublisher; processes: CommandProcessPort; lock: GitPublicMetadataLock;
  capabilityCatalog: RuntimeCapabilityCatalog;
  runtimeFactory?: ProductionGitAgentRuntimeFactory;
  assertCanDispatch(): void; nowUtcMs?: () => number;
}) {
  const gitAdapters = options.gitAdapters ?? selectTrustedGitAdapters();
  const { session } = options, db = session.database, now = options.nowUtcMs ?? Date.now;
  const context = createSqliteBatchDeliveryContext(session);
  let activeTransaction: CommandTransaction | undefined;
  const atomic = { ...context.atomic, transact<T>(operation: string, callback: (tx: CommandTransaction) => T): T {
    if (activeTransaction) return callback(activeTransaction);
    return context.atomic.transact(operation, tx => {
      activeTransaction = tx;
      try { return callback(tx); } finally { activeTransaction = undefined; }
    });
  } };
  const candidates = createSqliteBatchFinalizationCandidateStore(session, { nowUtcMs: now });
  const journal = createSqliteGitIntegrationJournal(session, { nowUtcMs: now });
  const resources = createSqliteFeatureResourceAccess(session, { nowUtcMs: now });
  const verification = createSqliteVerificationStore(session, { nowUtcMs: now });
  const pending = new Map<string, Promise<Awaited<ReturnType<ReturnType<typeof createBatchLeafFinalizationService>['run']>>>>();
  const shutdown = new AbortController();
  const outside = () => { if (db.inTransaction) throw new TypeError('Batch delivery I/O inside transaction'); };
  async function publish(projectId: string, kind: string, value: unknown) {
    outside();
    const content = Buffer.from(JSON.stringify(value));
    const published = await options.publisher.publishArtifact({ projectId, kind, mediaType: 'application/json',
      locator: `batch-delivery/${randomUUID()}/${kind}.json`, expectedHash: hashBytes(content), content: [content] });
    return { id: published.artifact.id, digest: published.artifact.contentHash! };
  }
  function hashBytes(content: Uint8Array) { return createHash('sha256').update(content).digest('hex'); }
  const confirm = (projectId: string) => async (identity: import('../ports/command-process.js').CommandProcessIdentity) => {
    await publish(projectId, 'batch-delivery-process', identity);
    return { launchId: identity.launchId };
  };
  function integrationProcesses(projectId: string, operationId: string, authorize: () => unknown) {
    function markStopped(launchId: string) {
      session.transactWrite('BatchDelivery.stopped', () => db.prepare(`UPDATE batch_delivery_processes
        SET stopped=1 WHERE project_id=? AND operation_id=? AND launch_id=?`).run(projectId, operationId, launchId));
    }
    const processes: CommandProcessPort = { async start(input, commit, signal) {
      authorize();
      const handle = await options.processes.start(input, async identity => {
        atomic.transact('BatchDelivery.process', () => db.prepare(`INSERT INTO batch_delivery_processes
          (project_id,operation_id,launch_id,process_identity,created_at) VALUES(?,?,?,?,?)`)
          .run(projectId, operationId, identity.launchId, JSON.stringify(identity), now()));
        const receipt = await commit(identity);
        authorize();
        return receipt;
      }, signal);
      void handle.stopped.then(stop => {
        if (stop.confirmed && session.isOpen()) markStopped(handle.identity.launchId);
      }).catch(() => {});
      return handle;
    } };
    async function stopped(passive = false) {
      outside();
      const rows = db.prepare(`SELECT launch_id,process_identity FROM batch_delivery_processes
        WHERE project_id=? AND operation_id=? AND stopped=0`).all(projectId, operationId) as {launch_id:string;process_identity:string}[];
      const census = passive && rows.length ? await createPassiveStopCensus() : undefined;
      for (const row of rows) {
        const identity = JSON.parse(row.process_identity);
        if (identity?.launchId !== row.launch_id) return false;
        const stop = passive ? await observeCommandProcessStopped(identity, census) : await options.processes.recoverStop?.(identity);
        if (!stop?.confirmed) return false;
        markStopped(row.launch_id);
      }
      return true;
    }
    return { processes, stopped };
  }
  async function prove(current: ReturnType<typeof context.snapshot>): Promise<BatchFinalizationLeafEvidence[]> {
    const git = gitAdapters.createGitCommitDriver({ processes: options.processes, signal: shutdown.signal,
      confirmProcessIdentity: confirm(current.batch.projectId) }).open({ repositoryBindingId: current.binding.id,
      repositoryBindingRevision: current.binding.bindingRevision, repoIdentity: current.binding.repoIdentity,
      canonicalPath: current.binding.canonicalPath, gitCommonDir: current.binding.gitCommonDir!, branch: '', baseCommit: current.snapshot.targetBaseline }, outside);
    const facts = await git.facts(current.snapshot.targetBaseline);
    if (facts.head !== current.snapshot.targetBaseline) fail('target_head_drift');
    for(const member of current.members) {
      if(await git.branchHead!(member.feature.branchName!)!==member.operation.actualCommit)fail('input_sha_drift');
      for(const ref of member.operation.intent.verificationRefs)if(ref.kind==='verification_batch') {
        await verifyStoredVerificationOutputs({verification,artifacts:options.artifacts,files:options.files},current.batch.projectId,ref.id);
      }
    }
    const evidence: BatchFinalizationLeafEvidence[] = [];
    for (const item of current.evidence) {
      const leaf = item.evidence;
      const head = await git.branchHead!(item.member.feature.branchName!);
      if (head !== leaf.commitSha || !await git.isAncestor(leaf.commitSha, leaf.commitSha)) fail('input_sha_drift');
      if (!await git.isAncestor(current.snapshot.targetBaseline, leaf.commitSha)) fail('ancestor_not_verified');
      for(const input of leaf.coveredInputs) {
        const member=current.members.find(member=>member.feature.id===input.inputId);
        if(!member || !await git.isAncestor(member.operation.actualCommit!,leaf.commitSha))fail('ancestor_not_verified');
      }
      evidence.push({ ...leaf, commitExists: true, branchHead: head });
    }
    return evidence;
  }

  async function recoverVerification(candidate: BatchFinalizationCandidate, assertCurrent: () => ReturnType<typeof context.snapshot>) {
    const fresh = assertCurrent();
    const { projectId, candidateId, integration } = candidate;
    if (integration?.status !== 'succeeded' || fresh.batch.revision !== candidate.batchRevision) return null;
    const readOperations = () => db.prepare(`SELECT id FROM git_operations WHERE project_id=? AND operation_type='integration'
      AND json_extract(budget_snapshot,'$.batchCandidateId')=? LIMIT 2`).all(projectId, candidateId) as {id:string}[];
    const rows = readOperations();
    if (rows.length !== 1) return null;
    const id = rows[0].id;
    const operation = atomic.transact('BatchDelivery.replayRead', tx => tx.getGitOperation(projectId, id));
    const proof = operation.integrationResult?.verificationEvidence;
    if (operation.status !== 'succeeded' || !proof?.planRef || !proof.resultRef
      || operation.actualCommit !== integration.commitSha || operation.actualTree !== integration.treeSha
      || operation.intent.repoIdentity !== fresh.binding.repoIdentity
      || operation.intent.ownerId !== `batch-delivery-${candidateId}`
      || operation.intent.budgetSnapshot?.batchRevision !== candidate.batchRevision
      || operation.intent.budgetSnapshot?.ownerVersion !== 1) return null;
    const stopped = () => !db.prepare(`SELECT launch_id FROM batch_delivery_processes WHERE project_id=? AND operation_id=? AND stopped=0 LIMIT 1`).get(projectId, id);
    if (!stopped()) return null;
    const verifier = createArtifactVerifier({ artifacts: options.artifacts, files: options.files, limits: { maxReadBytes: 16_000_000 } });
    if (!integration.evidenceId || !integration.evidenceDigest) return null;
    for (const ref of [proof.planRef, proof.resultRef, { id: integration.evidenceId, digest: integration.evidenceDigest }]) {
      const value = await verifier.verifyArtifact(projectId, ref.id);
      if (value.kind !== 'verified_ready' || value.contentHash !== ref.digest) return null;
    }
    if (proof.resultRef.id !== proof.evidenceId || proof.resultRef.digest !== proof.evidenceDigest) return null;
    const baseline = { repositoryBindingId: fresh.binding.id, repositoryBindingRevision: fresh.binding.bindingRevision,
      repoIdentity: fresh.binding.repoIdentity, canonicalPath: operation.intent.worktreePath,
      gitCommonDir: fresh.binding.gitCommonDir!, branch: 'HEAD', baseCommit: candidate.targetBaseline };
    const inspected = await gitAdapters.createWorkspaceInspector({ authorizedRoots: [options.dataRoot], integrationRepair: true,
      processes: options.processes, confirmProcessIdentity: confirm(projectId) }).inspect(baseline);
    if (inspected.repository.headCommit !== integration.commitSha || inspected.statusPorcelainBase64 !== '') return null;
    return atomic.transact('BatchDelivery.replayVerification', tx => {
      assertCurrent();
      if (!stopped() || !isDeepStrictEqual(readOperations(), rows)
        || tx.getGitOperation(projectId, id).revision !== operation.revision) return null;
      const result = { status: 'passed' as const, evidenceId: proof.evidenceId, evidenceDigest: proof.evidenceDigest };
      resources.releaseOwnerAfterStopInTransaction(projectId, { ownerId: operation.intent.ownerId, ownerVersion: 1 });
      candidates.recordVerificationResult(candidateId, result);
      return result;
    });
  }

  async function run(request: BatchFinalizationRunRequest) {
    options.assertCanDispatch(); shutdown.signal.throwIfAborted();
    const initial = context.snapshot(request.projectId, request.batchId);
    const evidence = await prove(initial);
    const assertCurrent = () => {
      options.assertCanDispatch(); shutdown.signal.throwIfAborted();
      const fresh = activeTransaction ? context.read(activeTransaction, request.projectId, request.batchId) : context.snapshot(request.projectId, request.batchId);
      if (!isDeepStrictEqual(fresh, initial)) fail('batch_delivery_inputs_changed');
      if (!existingRunBudgetAllowsIntegration(fresh.batch, { startedAtUtcMs: null, runTimeLimitMs: 1 }, now())) fail('budget_exhausted');
      return fresh;
    };
    assertCurrent();
    let execution: { plan: ReturnType<typeof createIntegrationExecutionPlan>; sourceId: string; ownerId: string;
      observation: IntegrationExecutionObservation; processes: CommandProcessPort; stopped(): Promise<boolean> } | undefined;
    const service = createBatchLeafFinalizationService({ candidates,
      batches: { read: () => assertCurrent().snapshot }, leaves: { read: (_project, id) => evidence.find(item => item.featureId === id) },
      recoverVerification: candidate => recoverVerification(candidate, assertCurrent),
      async recoverIntegration(candidate) {
        const blocked = (reason: string) => ({ status: 'unknown' as const, commitSha: null, treeSha: null,
          evidenceId: null, evidenceDigest: null, reason, workspacePreserved: true });
        const { projectId, batchId } = request;
        const rows = db.prepare(`SELECT id FROM git_operations WHERE project_id=? AND operation_type='integration'
          AND json_extract(budget_snapshot,'$.batchCandidateId')=? LIMIT 2`).all(projectId, candidate.candidateId) as {id:string}[];
        if (rows.length !== 1) return blocked('integration_operation_unresolved');
        const operationId = rows[0]!.id;
        const original = atomic.transact('BatchDelivery.recoveryRead', tx => tx.getGitOperation(projectId, operationId));
        const { intent } = original;
        const plan = intent.integrationPlan;
        const budget = intent.budgetSnapshot;
        const sourceId = budget?.sourcePlanId;
        const ownerId = `batch-delivery-${candidate.candidateId}`;
        const owner = { ownerId, ownerVersion: 1 };
        if (!plan || typeof sourceId !== 'string' || typeof budget?.sourcePlanRevision !== 'number') return blocked('integration_identity_changed');
        const sourceRevision = budget.sourcePlanRevision;
        const resourceSet = normalizeFeatureResourceSet({ projectId, resources: [
          { kind: 'feature_code_shared', key: 'feature-code' },
          { kind: 'worktree_write_exclusive', key: `worktree:${operationId}` },
        ] });
        const authorizeInTransaction = (tx: CommandTransaction) => {
          const fresh = assertCurrent();
          const current = tx.getGitOperation(projectId, operationId);
          const source = tx.getIntegrationPlan(projectId, sourceId);
          const anchor = fresh.members.find(member => member.feature.id === intent.featureId && member.run.id === intent.runId);
          if (current.status !== 'pending' || current.revision !== original.revision || current.intentDigest !== original.intentDigest
            || !anchor || anchor.run.batchId !== batchId || !candidate.leafFeatureIds.includes(anchor.feature.id)
            || plan.integrationId !== operationId || plan.projectId !== projectId || plan.batchId !== batchId || plan.phaseId !== candidate.phaseId
            || plan.successorFeatureId !== intent.featureId || plan.runId !== intent.runId
            || intent.codeDigest !== plan.inputDigest || intent.ownerId !== ownerId || budget.ownerVersion !== 1
            || budget.batchRevision !== candidate.batchRevision || fresh.batch.revision !== candidate.batchRevision
            || intent.repositoryBindingId !== fresh.binding.id || intent.repoIdentity !== fresh.binding.repoIdentity
            || plan.target.repoIdentity !== fresh.binding.repoIdentity || plan.target.canonicalPath !== fresh.binding.canonicalPath
            || plan.target.gitCommonDir !== fresh.binding.gitCommonDir || plan.target.baseCommit !== candidate.targetBaseline
            || intent.worktreePath !== join(options.dataRoot, 'projects', projectId, 'integrations', operationId)
            || !isDeepStrictEqual(intent.gitIdentity, fresh.delivery.gitIdentity)
            || intent.deliveryPolicyDigest !== candidate.strategySummary.deliveryPolicyDigest
            || !isDeepStrictEqual(plan.approvedInputs, candidate.approvedInputs) || !isDeepStrictEqual(plan.mergeOrder, candidate.mergeOrder)
            || !isDeepStrictEqual(plan.verificationScope, candidate.verificationScope)
            || !isDeepStrictEqual(budget.predecessorRevisions, Object.fromEntries(fresh.evidence.map(item => [item.member.feature.id, item.member.feature.revision])))
            || source.frozenAtUtcMs === null || source.revision !== sourceRevision + 1 || source.batchId !== batchId
            || source.integrationResult?.operationId !== operationId || source.integrationResult.operationStatus !== 'pending'
            || source.integrationResult.ownerId !== ownerId || source.integrationResult.ownerVersion !== 1) fail('integration_identity_changed');
          const leases = resources.listOwnerInTransaction(projectId, owner);
          assertIntegrationResourceFence({ projectId, integrationId: operationId, ...owner, resourceSet, leases }, now());
          return { intent, approvalCurrent: true, ...owner, resourceSet, leases };
        };
        const authorize = () => atomic.transact('BatchDelivery.recoveryAuthorize', authorizeInTransaction);
        const prefix = `integrations/${operationId}/`;
        const verificationStarted = () => db.prepare(`SELECT 1 FROM artifacts WHERE project_id=?
          AND storage_locator>=? AND storage_locator<? AND kind='integration-verification-plan' LIMIT 1`)
          .get(projectId, prefix, `integrations/${operationId}0`) !== undefined;
        if (verificationStarted()) return blocked('verification_reconciliation_required');
        const { processes, stopped } = integrationProcesses(projectId, operationId, authorize);
        try {
          authorize();
          const acknowledge = async (identity: import('../ports/command-process.js').CommandProcessIdentity) => ({ launchId: identity.launchId });
          const recovered = await createGitIntegrationReconciliationService({ atomic, journal, nowUtcMs: now,
            reader: createIntegrationGitRecoveryReader({ driverFor: () => gitAdapters.createGitCommitDriver({ processes, signal: shutdown.signal,
              confirmProcessIdentity: acknowledge }) }),
            readAuthorization: (_input, tx) => tx ? authorizeInTransaction(tx) : authorize(),
            verifyWriterStopped: () => stopped(true),
          }).reconcile({ projectId, operationId });
          let observed = recovered.observation;
          if (recovered.reasonCode || !observed?.workspace) return blocked(recovered.reasonCode ?? 'integration_workspace_unresolved');
          const append = (value: IntegrationExecutionObservation) => atomic.transact('BatchDelivery.recoveryObservation', tx => {
            const auth = authorizeInTransaction(tx);
            journal.append(tx, projectId, operationId, original.revision, value);
            return auth;
          });
          if (observed.outcome === 'merging') {
            const worktree = observed.workspace;
            const workspace = gitAdapters.createIntegrationGitWorkspace({ commandProcess: processes, metadataLock: options.lock,
              confirmProcessIdentity: acknowledge });
            const resumed = await workspace.resume!({ plan, integrationPath: intent.worktreePath, owner, gitIdentity: intent.gitIdentity,
              signal: shutdown.signal, beforeWrite: () => { authorize(); },
              onStep: next => { append({ outcome: 'merging', reason: null, workspace: next, steps: next.steps }); },
            }, worktree);
            if (resumed.status !== 'ready') return blocked(resumed.reason ?? 'integration_workspace_unresolved');
            const merged = await workspace.merge(resumed.workspace!);
            observed = { outcome: merged.status === 'succeeded' ? 'pending_verification' : merged.status === 'unknown' ? 'unknown' : 'blocked',
              reason: merged.reason, workspace: merged.workspace, steps: merged.steps };
            append(observed);
          }
          if (observed.outcome !== 'pending_verification' || !observed.workspace) return blocked(observed.reason ?? 'integration_pending');
          if (!await stopped(true)) return blocked('integration_stop_unconfirmed');
          if (candidate.integration?.status === 'succeeded' && (candidate.integration.commitSha !== observed.workspace.currentHead
            || candidate.integration.treeSha !== observed.workspace.facts.tree)) return blocked('integration_head_drift');
          const ref = await publish(projectId, 'batch-integration-observation', { candidateId: candidate.candidateId, observation: observed,
            previousIntegration: candidate.integration });
          authorize();
          execution = { plan, sourceId, ownerId, observation: observed, processes, stopped: () => stopped(true) };
          return { status: 'succeeded', commitSha: observed.workspace.currentHead, treeSha: observed.workspace.facts.tree,
            evidenceId: ref.id, evidenceDigest: ref.digest, workspacePreserved: true };
        } catch (error) {
          return blocked(error instanceof StorageError && typeof error.details?.reason === 'string'
            ? error.details.reason : 'integration_reconciliation_failed');
        }
      },
      async integrate(candidate) {
        const fresh = assertCurrent();
        const anchor = fresh.members.find(member => member.run.batchId === request.batchId && candidate.leafFeatureIds.includes(member.feature.id));
        if (!anchor) fail('batch_delivery_anchor_missing');
        const plan = createIntegrationExecutionPlan({ projectId: request.projectId, phaseId: fresh.phase.id,
          finalizationCandidateId: candidate.candidateId,
          batchId: request.batchId, runId: anchor.run.id, successorFeatureId: anchor.feature.id,
          target: { baseCommit: candidate.targetBaseline, repoIdentity: fresh.binding.repoIdentity,
            canonicalPath: fresh.binding.canonicalPath, gitCommonDir: fresh.binding.gitCommonDir! },
          approvedInputs: candidate.approvedInputs, mergeOrder: candidate.mergeOrder, verificationScope: candidate.verificationScope, integrationResult: null,
          predecessors: candidate.leaves.map(leaf => ({ projectId: request.projectId, phaseId: fresh.phase.id,
            batchId: request.batchId, runId: anchor.run.id, featureId: leaf.featureId, dependencyPassed: true,
            coveredInputIds: leaf.coveredInputs.map(input => input.inputId), delivery: { commitSha: leaf.commitSha,
              repoIdentity: leaf.repoIdentity, inputDigest: computeCoveredInputDigest(leaf.coveredInputs), evidenceId: leaf.evidenceId, evidenceDigest: leaf.evidenceDigest } })) });
        const source = atomic.transact('BatchDelivery.freezePlan', tx => {
          assertCurrent();
          const created = tx.createIntegrationPlan({ projectId: request.projectId, phaseId: fresh.phase.id, batchId: request.batchId,
            successorFeatureId: anchor.feature.id, targetBaseline: candidate.targetBaseline, approvedInputs: candidate.approvedInputs,
            predecessors: plan.predecessors.map(parent => ({ projectId: request.projectId, phaseId: fresh.phase.id, featureId: parent.featureId,
              dependencyPassed: true, coveredInputIds: parent.coveredInputIds, ancestorVerified: true,
              delivery: { commitSha: parent.delivery!.commitSha, evidenceId: parent.delivery!.evidenceId, evidenceDigest: parent.delivery!.evidenceDigest } })),
            mergeOrder: plan.mergeOrder, verificationScope: plan.verificationScope,
            strategySummary: { ...candidate.strategySummary, finalizationCandidateId: candidate.candidateId }, integrationResult: null });
          return tx.freezeIntegrationPlan({ projectId: request.projectId, integrationId: created.integrationId, expectedRevision: created.revision });
        });
        const ownerId = `batch-delivery-${candidate.candidateId}`;
        const resourceSet = normalizeFeatureResourceSet({ projectId: request.projectId, resources: [
          { kind: 'feature_code_shared', key: 'feature-code' }, { kind: 'worktree_write_exclusive', key: `worktree:${plan.integrationId}` } ] });
        const owner = { ownerId, ownerVersion: 1 };
        atomic.transact('BatchDelivery.acquire', () => resources.acquireInTransaction({ resourceSet, owner, leaseUntilUtcMs: fresh.batch.deadlineAtUtcMs }));
        const workspacePath = join(options.dataRoot, 'projects', request.projectId, 'integrations', plan.integrationId);
        await mkdir(join(options.dataRoot,'projects',request.projectId,'integrations'), { recursive: true, mode: 0o700 });
        const intent = { operationId: plan.integrationId, projectId: request.projectId, featureId: anchor.feature.id,
          runId: anchor.run.id, attemptId: null, executionVersion: 1, operationType: 'integration' as const,
          repositoryBindingId: fresh.binding.id, repoIdentity: fresh.binding.repoIdentity, worktreePath: workspacePath,
          expectedHead: plan.target.baseCommit, candidateTree: plan.target.baseCommit, codeDigest: plan.inputDigest,
          verificationRefs: [], approvalRefs: [], message: 'Batch leaf integration', gitIdentity: fresh.delivery.gitIdentity,
          deliveryPolicyDigest: String(candidate.strategySummary.deliveryPolicyDigest), runtimeSource: null,
          ownerId, hostInstanceId: `batch-delivery-${request.batchId}`, integrationPlan: plan,
          expectedFeatureRevision: anchor.feature.revision, budgetSnapshot: { ownerVersion: 1, sourcePlanId: source.integrationId,
            sourcePlanRevision: source.revision, batchCandidateId: candidate.candidateId, batchRevision: fresh.batch.revision,
            predecessorRevisions: Object.fromEntries(fresh.evidence.map(item => [item.member.feature.id,item.member.feature.revision])) } };
        const authorize = () => {
          assertCurrent();
          const leases = atomic.transact('BatchDelivery.leases', () => resources.listOwnerInTransaction(request.projectId, owner));
          assertIntegrationResourceFence({ projectId: request.projectId, integrationId: plan.integrationId, ownerId,
            ownerVersion: 1, resourceSet, leases }, now());
          return { intent, approvalCurrent: true, budgetAllowed: true, ownerVersion: 1, resourceSet, leases, writerIdentity: { operationId: plan.integrationId } };
        };
        const { processes, stopped } = integrationProcesses(request.projectId, plan.integrationId, authorize);
        const workspace = gitAdapters.createIntegrationGitWorkspace({ commandProcess: processes, metadataLock: options.lock,
          confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) });
        const observed = await createDeterministicIntegrationService({ atomic, journal, workspace, nowUtcMs: now,
          batchFinalization: { candidateId: candidate.candidateId, batchRevision: fresh.batch.revision },
          readAuthorization: authorize, verifyWriterStopped: () => stopped() }).start({ projectId: request.projectId, operationId: plan.integrationId,
            commandId: request.commandId, expectedFeatureRevision: anchor.feature.revision, inputDigest: plan.inputDigest }, { signal: shutdown.signal });
        execution = { plan, sourceId: source.integrationId, ownerId, observation: observed, processes, stopped };
        const ref = await publish(request.projectId,'batch-integration-observation', { candidateId: candidate.candidateId, observation: observed });
        if (observed.outcome !== 'pending_verification' || !observed.workspace) {
          if(observed.outcome==='blocked' && await stopped()) {
            atomic.transact('BatchDelivery.blocked',tx=>{
              assertCurrent();
              const operation=tx.getGitOperation(request.projectId,plan.integrationId);
              tx.finalizeGitOperation({projectId:request.projectId,operationId:plan.integrationId,expectedRevision:operation.revision,
                status:'failed',actualCommit:observed.workspace?.currentHead ?? plan.target.baseCommit,
                actualTree:observed.workspace?.facts.tree ?? null,exitCode:1,durationMs:null,
                reasonCode:observed.reason ?? 'integration_failed',deliveryStatus:'not_requested',settledAtUtcMs:now(),
                recoveryState:'preserved',workspacePreserved:true});
              const frozen=tx.getIntegrationPlan(request.projectId,source.integrationId);
              tx.updateIntegrationPlanStatus({projectId:request.projectId,integrationId:source.integrationId,expectedRevision:frozen.revision,
                status:'blocked',blockReasons:['integration_evidence_incomplete'],staleReasons:[],operationId:plan.integrationId,ownerId,ownerVersion:1});
              resources.releaseOwnerAfterStopInTransaction(request.projectId,owner);
            });
          }
          return { status: observed.outcome === 'unknown' ? 'unknown' : 'blocked', commitSha: null, treeSha: null,
            evidenceId: ref.id, evidenceDigest: ref.digest, reason: observed.reason ?? 'integration_pending', workspacePreserved: true };
        }
        if (!await stopped()) fail('integration_stop_unconfirmed');
        return { status: 'succeeded', commitSha: observed.workspace.currentHead, treeSha: observed.workspace.facts.tree,
          evidenceId: ref.id, evidenceDigest: ref.digest, workspacePreserved: true };
      },
      async verify(candidate) {
        assertCurrent();
        if (!execution?.observation.workspace) fail('integration_candidate_missing');
        const { plan, sourceId, ownerId, processes, stopped } = execution;
        await prepareIntegrationDependencies({
          workspace: execution.observation.workspace.path,
          checkKeys: candidate.verificationScope,
          stagingRoot: join(options.dataRoot, 'dependency-staging'),
          candidates: [initial.binding.canonicalPath, ...initial.members.map(member => member.operation.intent.worktreePath)],
          assertCurrent: async () => { outside(); assertCurrent(); },
        });
        const executor = createNodeIntegrationVerificationExecutor({ processes,
          artifacts: options.artifacts, files: options.files, publisher: options.publisher,
          driverFor: () => gitAdapters.createGitCommitDriver({ processes, signal: shutdown.signal, confirmProcessIdentity: confirm(request.projectId) }),
          inspector: gitAdapters.createWorkspaceInspector({ authorizedRoots: [options.dataRoot], integrationRepair: true,
            processes, confirmProcessIdentity: confirm(request.projectId) }),
          authorize: async () => { const fresh = assertCurrent(); return { deadlineUtcMs: fresh.batch.deadlineAtUtcMs,
            bindingId: fresh.binding.id, bindingRevision: fresh.binding.bindingRevision }; },
          confirmProcessIdentity: async (_input, identity) => confirm(request.projectId)(identity),
          resolveCwd: async (root, ref) => { if (ref === null) return root;
            const resolved = await createBaselineWorkspaceReader().resolveContainedCwd(root,ref);
            if (resolved.status !== 'inside') fail('verification_cwd_invalid'); return resolved.canonicalPath; },
          resolveEnvironment: ref => { if (ref !== null) fail('verification_environment_unavailable'); return {}; },
          assertOutsideTransaction: outside, nowUtcMs: now, signal: shutdown.signal });
        const result = await createIntegrationVerificationService({ atomic, journal, executor, nowUtcMs: now,
          readAuthorization: () => { assertCurrent(); return true; } }).run({ projectId: request.projectId,
            operationId: plan.integrationId, ownerId, ownerVersion: 1, verificationPlan: initial.policy, targets: candidate.verificationScope });
        const source = atomic.transact('BatchDelivery.result', tx => tx.getIntegrationPlan(request.projectId,sourceId));
        const proof = source.integrationResult?.verificationEvidence;
        if (!await stopped()) {
          atomic.transact('BatchDelivery.quarantine',()=>resources.quarantineOwnerInTransaction(request.projectId,{ownerId,ownerVersion:1},'integration_stop_unconfirmed'));
          fail('integration_stop_unconfirmed');
        }
        atomic.transact('BatchDelivery.release', () => resources.releaseOwnerAfterStopInTransaction(request.projectId,{ownerId,ownerVersion:1}));
        if (result.outcome !== 'passed' || !proof) return { status: 'failed', evidenceId: proof?.evidenceId ?? null,
          evidenceDigest: proof?.evidenceDigest ?? null, reason: result.reason };
        await prove(assertCurrent());
        return { status: 'passed', evidenceId: proof.evidenceId, evidenceDigest: proof.evidenceDigest };
      },
    });
    return service.run(request);
  }
  const finalization = {
    prepare: async (request: BatchFinalizationRunRequest) => { const current = context.snapshot(request.projectId,request.batchId);
      const evidence = await prove(current); return createBatchLeafFinalizationService({ candidates,
        batches: { read: () => current.snapshot }, leaves: { read: (_p,id) => evidence.find(item=>item.featureId===id) } }).prepare(request); },
    run(request: BatchFinalizationRunRequest) {
      const key = `${request.projectId}:${request.batchId}:${request.commandId}`;
      const existing = pending.get(key); if (existing) return existing;
      const work = (request.reverification ? reverification.run(request)
        : request.repairAuthorizationId===undefined ? run(request) : repairExecution.run(request))
        .finally(() => pending.delete(key)); pending.set(key,work); return work;
    },
  };
  const repairExecution=createBatchRepairExecution({...options,gitAdapters,nowUtcMs:now,signal:shutdown.signal,
    prepare:request=>finalization.prepare(request),prove});
  const reverification = createBatchReverification({ ...options,gitAdapters, nowUtcMs: now, signal: shutdown.signal,
    prepare: request => finalization.prepare(request), prove });
  const approvalSnapshots = new Map<string, { material: string; leaves: BatchFinalizationLeafEvidence[] }>();
  const approvalService = createPhaseDeliveryApprovalService({ approvals: createSqlitePhaseDeliveryApprovalStore(session,{nowUtcMs:now}), nowUtcMs:now,
    snapshots: { read(projectId,phaseId,batchId,candidateId) {
      const row = db.prepare('SELECT command_id FROM phase_delivery_candidates WHERE project_id=? AND batch_id=? AND id=?').get(projectId,batchId,candidateId) as {command_id:string}|undefined;
      const candidate = row && candidates.read(projectId,batchId,row.command_id);
      if (!candidate || candidate.phaseId!==phaseId) return null;
      const fresh = context.snapshot(projectId,batchId);
      const proven = approvalSnapshots.get(candidateId);
      if (!proven || proven.material !== hash(fresh)) fail('approval_evidence_not_current');
      const batches = [...new Map(fresh.members.map(member => [member.run.batchId,member.run])).values()].map(run => atomic.transact('BatchDelivery.approvalBatch',tx=>tx.getExecutionBatch(projectId,run.batchId)));
      if (batches.some(batch=>batch.status!=='succeeded')) fail('phase_batch_not_succeeded');
      const snapshot: PhaseDeliveryApprovalSnapshot = { candidate, batch: {projectId,phaseId,batchId,revision:fresh.batch.revision,status:'succeeded',approved:true,
        scopeDigest:candidate.scopeDigest,inputDigest:candidate.inputDigest,budgetSummary:{limits:fresh.batch.budgetSnapshot,
          runsCreated:fresh.batch.runsCreated,attemptsCreated:fresh.batch.attemptsCreated,runtimeStarts:fresh.batch.runtimeStarts},
        stopSummary:{status:'confirmed'},codeSummary:{commit:candidate.integration?.commitSha},planSummary:{approvedInputs:fresh.snapshot.approvedInputs},manualBlock:false},
        phaseScope:{phase:{projectId,phaseId,revision:fresh.phase.revision,status:fresh.phase.status},
          dagDigest:computePhaseDeliveryDagDigest(fresh.phaseAllIds,fresh.phaseEdges),featureIds:fresh.phaseAllIds,dependencies:fresh.phaseEdges,
          batches:batches.map(batch=>({batchId:batch.id,revision:batch.revision,status:'succeeded',approved:true,featureIds:batch.scopeSnapshot.featureIds as string[]})),
          approvedInputs:fresh.snapshot.approvedInputs,targetBaseline:fresh.snapshot.targetBaseline,strategySummary:fresh.snapshot.strategySummary,
          leaves:proven.leaves} };
      return snapshot;
    } } });
  const approval = { async approve(request: PhaseDeliveryApprovalRequest) {
    const fresh = context.snapshot(request.projectId,request.batchId);
    const batchMembers = new Set(fresh.snapshot.featureIds);
    if (enumeratePhaseDeliveryLeaves(fresh.phaseAllIds,fresh.phaseEdges).some(id=>!batchMembers.has(id))) fail('phase_leaf_outside_batch');
    const leaves = await prove(fresh);
    const row = db.prepare('SELECT command_id FROM phase_delivery_candidates WHERE project_id=? AND id=? AND batch_id=?')
      .get(request.projectId,request.candidateId,request.batchId) as {command_id:string}|undefined;
    const candidate = row && candidates.read(request.projectId,request.batchId,row.command_id);
    if (!candidate) return approvalService.approve(request);
    const operationRow=db.prepare("SELECT id FROM git_operations WHERE project_id=? AND json_extract(budget_snapshot,'$.batchCandidateId')=? ORDER BY created_at DESC LIMIT 1")
      .get(request.projectId,request.candidateId) as {id:string}|undefined;
    if(!operationRow)fail('integration_candidate_missing');
    const operation=atomic.transact('BatchDelivery.approvalOperation',tx=>tx.getGitOperation(request.projectId,operationRow.id));
    if(operation.status!=='succeeded' || operation.actualCommit!==candidate.integration?.commitSha
      || operation.actualTree!==candidate.integration?.treeSha)fail('approval_evidence_changed');
    const baseline={repositoryBindingId:fresh.binding.id,repositoryBindingRevision:fresh.binding.bindingRevision,
      repoIdentity:fresh.binding.repoIdentity,canonicalPath:operation.intent.worktreePath,gitCommonDir:fresh.binding.gitCommonDir!,
      branch:'HEAD',baseCommit:candidate.targetBaseline};
    const integrated=gitAdapters.createGitCommitDriver({processes:options.processes,signal:shutdown.signal,confirmProcessIdentity:confirm(request.projectId)}).open(baseline,outside);
    const facts=await integrated.facts();
    if(facts.head!==candidate.integration?.commitSha || facts.tree!==candidate.integration?.treeSha)fail('integration_head_drift');
    for(const leaf of leaves)if(!await integrated.isAncestor(leaf.commitSha!,facts.head))fail('ancestor_not_verified');
    const inspected=await gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],integrationRepair:true,processes:options.processes,
      confirmProcessIdentity:confirm(request.projectId)}).inspect(baseline);
    if(inspected.repository.headCommit!==facts.head || inspected.statusPorcelainBase64!=='')fail('integration_workspace_changed');
    const verifier = createArtifactVerifier({artifacts:options.artifacts,files:options.files,limits:{maxReadBytes:16_000_000}});
    for (const ref of [candidate.integration,candidate.verification]) {
      if (!ref?.evidenceId || !ref.evidenceDigest) fail('approval_evidence_missing');
      const checked = await verifier.verifyArtifact(request.projectId,ref.evidenceId);
      if (checked.kind!=='verified_ready' || checked.contentHash!==ref.evidenceDigest) fail('approval_evidence_changed');
    }
    if (db.prepare(`SELECT p.launch_id FROM batch_delivery_processes p JOIN git_operations g ON g.project_id=p.project_id AND g.id=p.operation_id
      WHERE p.project_id=? AND json_extract(g.budget_snapshot,'$.batchCandidateId')=? AND p.stopped=0 LIMIT 1`).get(request.projectId,request.candidateId)) fail('integration_stop_unconfirmed');
    approvalSnapshots.set(request.candidateId,{material:hash(fresh),leaves});
    try { return await approvalService.approve(request); }
    finally { approvalSnapshots.delete(request.candidateId); }
  } };
  const repairAuthorization=createBatchRepairAuthorization({session,context,prove,nowUtcMs:now,
    capabilityCatalog:options.capabilityCatalog,assertCanDispatch:options.assertCanDispatch,
    inspector:gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],integrationRepair:true,processes:options.processes,
      confirmProcessIdentity:async identity=>({launchId:identity.launchId})})});
  return { finalization, approval, repairAuthorization,
    async recoverRecordedVerification(projectId: string, batchId: string, commandId: string) {
      const candidate = candidates.read(projectId, batchId, commandId);
      if (candidate?.status !== 'awaiting_verification') return;
      options.assertCanDispatch();
      const initial = context.snapshot(projectId, batchId);
      await prove(initial);
      await recoverVerification(candidate, () => {
        options.assertCanDispatch();
        shutdown.signal.throwIfAborted();
        const fresh = activeTransaction ? context.read(activeTransaction, projectId, batchId) : context.snapshot(projectId, batchId);
        if (!isDeepStrictEqual(fresh, initial)) fail('batch_delivery_inputs_changed');
        return fresh;
      });
    },
    async recover() {
      const rows=db.prepare('SELECT project_id,operation_id,launch_id,process_identity FROM batch_delivery_processes WHERE stopped=0 ORDER BY created_at LIMIT 257')
        .all() as {project_id:string;operation_id:string;launch_id:string;process_identity:string}[];
      if(rows.length>256)fail('batch_delivery_recovery_limit');
      for(const row of rows) {
        if(!options.processes.recoverStop || !(await options.processes.recoverStop(JSON.parse(row.process_identity))).confirmed)fail('batch_delivery_stop_unconfirmed');
        session.transactWrite('BatchDelivery.recoverStop',()=>db.prepare('UPDATE batch_delivery_processes SET stopped=1 WHERE project_id=? AND operation_id=? AND launch_id=?')
          .run(row.project_id,row.operation_id,row.launch_id));
      }
      const unresolvedRepair=db.prepare(`SELECT e.authorization_id FROM batch_repair_events e WHERE e.event_key='claim'
        AND NOT EXISTS(SELECT 1 FROM batch_repair_events s WHERE s.project_id=e.project_id AND s.authorization_id=e.authorization_id
          AND s.event_key='runtime-stopped') LIMIT 1`).get();
      if(unresolvedRepair)fail('batch_repair_reconciliation_required');
      // An interrupted candidate is preserved for explicit reconciliation, never blindly merged again.
      const interrupted=db.prepare(`SELECT project_id,batch_id,command_id,id FROM phase_delivery_candidates WHERE status='pending_integration' LIMIT 129`)
        .all() as {project_id:string;batch_id:string;command_id:string;id:string}[];
      if(interrupted.length>128)fail('batch_delivery_recovery_limit');
      for(const row of interrupted) candidates.recordIntegrationResult(row.id,{status:'unknown',commitSha:null,treeSha:null,
        evidenceId:null,evidenceDigest:null,reason:'host_interrupted',workspacePreserved:true});
    },
    listAutomatic(): { projectId: string; batchId: string; recoveryCommandId?: string }[] {
      const rows = db.prepare(`SELECT b.project_id,b.id FROM execution_batches b WHERE b.status='succeeded'
        AND NOT EXISTS(SELECT 1 FROM phase_delivery_candidates c WHERE c.project_id=b.project_id AND c.batch_id=b.id)
        ORDER BY b.updated_at,b.id LIMIT 32`).all() as {project_id:string;id:string}[];
      const recoverable = db.prepare(`SELECT c.project_id,c.batch_id,c.command_id FROM phase_delivery_candidates c
        WHERE c.status='awaiting_verification' AND EXISTS (SELECT 1 FROM git_operations g
          WHERE g.project_id=c.project_id AND g.operation_type='integration' AND g.status='succeeded'
            AND json_extract(g.budget_snapshot,'$.batchCandidateId')=c.id)
        ORDER BY c.updated_at,c.id LIMIT 32`).all() as {project_id:string;batch_id:string;command_id:string}[];
      return [...rows.flatMap(row => {
        try { context.snapshot(row.project_id,row.id);return [{projectId:row.project_id,batchId:row.id}]; }
        catch (error) {
          if(error instanceof StorageError && error.details?.reason==='phase_integration_checks_missing') return [{projectId:row.project_id,batchId:row.id}];
          return [];
        }
      }), ...recoverable.map(row => ({ projectId: row.project_id, batchId: row.batch_id, recoveryCommandId: row.command_id }))];
    },
    activeCount: () => pending.size + unconfirmedProcesses(),
    enterQuiesce() { shutdown.abort(); return {accepted:pending.size}; },
    async awaitQuiesce(budgetMs:number) { let timer:ReturnType<typeof setTimeout>|undefined;
      try { await Promise.race([Promise.allSettled(pending.values()),new Promise<void>(resolve=>{timer=setTimeout(resolve,budgetMs);})]); }
      finally { if(timer)clearTimeout(timer); } const active=pending.size+unconfirmedProcesses();return {confirmed:active===0,pending:active?['batch_delivery']:[]}; },
  };
  function unconfirmedProcesses() {
    const processes=(db.prepare(`SELECT COUNT(*) AS n FROM batch_delivery_processes p JOIN git_operations g ON g.project_id=p.project_id AND g.id=p.operation_id
      WHERE json_type(g.budget_snapshot,'$.batchCandidateId')='text' AND p.stopped=0`).get() as {n:number}).n;
    const repairs=(db.prepare(`SELECT COUNT(*) AS n FROM batch_repair_events e WHERE e.event_key='claim'
      AND NOT EXISTS(SELECT 1 FROM batch_repair_events s WHERE s.project_id=e.project_id AND s.authorization_id=e.authorization_id
        AND s.event_key='runtime-stopped')`).get() as {n:number}).n;
    return processes+repairs;
  }
}
