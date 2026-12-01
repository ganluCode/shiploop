import { selectTrustedGitAdapters, type TrustedGitAdapters } from './fs/git-adapter-selection.js';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { StorageError } from '../ports/errors.js';
import { normalizeFeatureResourceSet } from '../ports/feature-resources.js';
import { createIntegrationExecutionPlan } from '../ports/integration-execution-plan.js';
import { assertIntegrationResourceFence } from '../application/integration-resource-fence.js';
import { existingRunBudgetAllowsIntegration } from '../application/integration-budget.js';
import type { BatchFinalizationRunRequest, BatchFinalizationRunResult, BatchFinalizationPrepareResult } from '../application/batch-leaf-finalization.js';
import type { ArtifactPublisher } from '../application/artifact-publish.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { CommandProcessPort, CommandProcessIdentity } from '../ports/command-process.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';
import { createSqliteBatchDeliveryContext } from './sqlite/batch-delivery-context.js';
import { createSqliteBatchFinalizationCandidateStore } from './sqlite/batch-finalization-candidate-store.js';
import { createSqliteFeatureResourceAccess } from './sqlite/feature-resources.js';
import { createSqliteGitIntegrationJournal } from './sqlite/git-integration-journal.js';
import { observeCommandProcessStopped } from './process/command-process.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import { prepareIntegrationDependencies } from './fs/integration-dependencies.js';
import { createNodeIntegrationVerificationExecutor } from './integration-verification.js';

/** Rechecks an already merged candidate. No Run, merge, commit or model is started. */
export function createBatchReverification(options: {
  gitAdapters?: TrustedGitAdapters;
  session: SqliteStorageSession; dataRoot: string; processes: CommandProcessPort;
  artifacts: ArtifactStore; files: ArtifactFileStore; publisher: ArtifactPublisher;
  nowUtcMs(): number; signal: AbortSignal; assertCanDispatch(): void;
  prepare(request: BatchFinalizationRunRequest): Promise<BatchFinalizationPrepareResult>;
  prove(current: ReturnType<ReturnType<typeof createSqliteBatchDeliveryContext>['snapshot']>): Promise<unknown>;
}) {
  const gitAdapters = options.gitAdapters ?? selectTrustedGitAdapters();
  const { session, nowUtcMs: now } = options, db = session.database;
  const context = createSqliteBatchDeliveryContext(session);
  let active: CommandTransaction | undefined;
  const atomic = { ...context.atomic, transact<T>(operation: string, callback: (tx: CommandTransaction) => T): T {
    if (active) return callback(active);
    return context.atomic.transact(operation, tx => { active = tx; try { return callback(tx); } finally { active = undefined; } });
  } };
  const candidates = createSqliteBatchFinalizationCandidateStore(session, { nowUtcMs: now });
  const resources = createSqliteFeatureResourceAccess(session, { nowUtcMs: now });
  const journal = createSqliteGitIntegrationJournal(session, { nowUtcMs: now });
  function fail(reason: string, details: Record<string, unknown> = {}): never {
    throw new StorageError('conflict', 'BatchReverification', reason, { details: { reason, ...details } });
  }
  const outside = () => { if (db.inTransaction) throw new TypeError('Batch reverification I/O inside transaction'); };
  return { async run(request: BatchFinalizationRunRequest): Promise<BatchFinalizationRunResult> {
    const input = request.reverification!;
    const initial = context.snapshot(request.projectId, request.batchId);
    const row = db.prepare('SELECT command_id FROM phase_delivery_candidates WHERE project_id=? AND batch_id=? AND id=?')
      .get(request.projectId, request.batchId, input.candidateId) as { command_id: string } | undefined;
    const source = row && candidates.read(request.projectId, request.batchId, row.command_id);
    if (!source || source.phaseId !== request.phaseId) fail('candidate_identity_mismatch');
    if (source.revision !== input.expectedCandidateRevision || initial.batch.revision !== request.expectedBatchRevision) fail('stale_revision');
    if (source.status !== 'blocked' || source.integration?.status !== 'succeeded' || !source.integration.commitSha
      || !source.verification || !['failed', 'inconclusive'].includes(source.verification.status)) fail('batch_reverification_not_applicable');
    const operationRows = db.prepare(`SELECT id FROM git_operations WHERE project_id=? AND operation_type='integration'
      AND json_extract(budget_snapshot,'$.batchCandidateId')=? LIMIT 2`).all(request.projectId, source.candidateId) as { id: string }[];
    if (operationRows.length !== 1) fail('integration_operation_unresolved');
    const operation = atomic.transact('BatchReverification.source', tx => tx.getGitOperation(request.projectId, operationRows[0]!.id));
    const plan = operation.intent.integrationPlan;
    const observation = atomic.transact('BatchReverification.journal', tx => journal.read(tx, request.projectId, operation.intent.operationId));
    if (!plan || !observation?.workspace || operation.status !== 'failed'
      || operation.actualCommit !== source.integration.commitSha || operation.actualTree !== source.integration.treeSha
      || plan.finalizationCandidateId !== source.candidateId || plan.batchId !== request.batchId
      || plan.phaseId !== request.phaseId || !isDeepStrictEqual(plan.verificationScope, source.verificationScope)
      || !isDeepStrictEqual(plan.approvedInputs, source.approvedInputs)
      || operation.intent.repositoryBindingId !== initial.binding.id || operation.intent.repoIdentity !== initial.binding.repoIdentity
      || operation.intent.worktreePath !== join(options.dataRoot, 'projects', request.projectId, 'integrations', operation.intent.operationId)
      || observation.workspace.currentHead !== source.integration.commitSha
      || observation.workspace.steps.length !== plan.mergeOrder.length) fail('integration_identity_changed');
    const original = observation.workspace;
    const baseline = { repositoryBindingId: initial.binding.id, repositoryBindingRevision: initial.binding.bindingRevision,
      canonicalPath: original.path, gitCommonDir: original.gitCommonDir, repoIdentity: original.repoIdentity,
      branch: 'HEAD', baseCommit: plan.target.baseCommit };
    function current() {
      options.assertCanDispatch(); options.signal.throwIfAborted();
      const fresh = active ? context.read(active, request.projectId, request.batchId) : context.snapshot(request.projectId, request.batchId);
      if (!isDeepStrictEqual(fresh, initial)) fail('batch_delivery_inputs_changed');
      if (!existingRunBudgetAllowsIntegration(fresh.batch, { startedAtUtcMs: null, runTimeLimitMs: 1 }, now())) fail('budget_exhausted');
      const latest = candidates.read(request.projectId, request.batchId, source!.commandId);
      const op = atomic.transact('BatchReverification.fence', tx => tx.getGitOperation(request.projectId, operation.intent.operationId));
      if (latest?.revision !== source!.revision || op.revision !== operation.revision || op.intentDigest !== operation.intentDigest) fail('stale_revision');
    }
    async function stopped(operationId: string) {
      outside();
      const pending = db.prepare('SELECT launch_id,process_identity FROM batch_delivery_processes WHERE project_id=? AND operation_id=? AND stopped=0')
        .all(request.projectId, operationId) as { launch_id: string; process_identity: string }[];
      for (const row of pending) {
        const identity = JSON.parse(row.process_identity);
        if (identity.launchId !== row.launch_id || !(await observeCommandProcessStopped(identity)).confirmed) return false;
        session.transactWrite('BatchReverification.stop', () => db.prepare('UPDATE batch_delivery_processes SET stopped=1 WHERE project_id=? AND operation_id=? AND launch_id=?')
          .run(request.projectId, operationId, row.launch_id));
      }
      return true;
    }
    current();
    if (!await stopped(operation.intent.operationId)) fail('integration_stop_unconfirmed');
    await options.prove(initial);
    const confirmRead = async (identity: CommandProcessIdentity) => ({ launchId: identity.launchId });
    const inspector = gitAdapters.createWorkspaceInspector({ authorizedRoots: [options.dataRoot], integrationRepair: true,
      processes: options.processes, confirmProcessIdentity: confirmRead });
    const before = await inspector.inspect(baseline);
    if (before.statusPorcelainBase64 !== '') fail('integration_workspace_dirty');
    const driver = gitAdapters.createGitCommitDriver({ processes: options.processes, signal: options.signal, confirmProcessIdentity: confirmRead });
    const git = driver.open(baseline, current);
    const facts = await git.facts();
    if (facts.head !== input.candidateCommitSha) fail('integration_head_drift');
    if (facts.head !== source.integration.commitSha && (facts.parents.length !== 1 || facts.parents[0] !== source.integration.commitSha)) fail('repair_candidate_source_mismatch');
    for (const leaf of source.leaves) if (!await git.isAncestor(leaf.commitSha, facts.head)) fail('ancestor_not_verified');
    const prepared = await options.prepare(request);
    if (!prepared.candidate) return { status: 'blocked', candidate: null, blockReasons: prepared.blockReasons };
    let candidate = prepared.candidate;
    if (candidate.status === 'ready_for_phase_approval') return { status: candidate.status, candidate, blockReasons: [] };
    if (candidate.status !== 'pending_integration' || candidate.commandId !== request.commandId
      || candidate.inputDigest !== source.inputDigest || candidate.scopeDigest !== source.scopeDigest) fail('reverification_scope_changed');
    const { schemaVersion: _schema, integrationId: _id, inputDigest: _digest, status: _status, ...planInput } = plan;
    const recheckPlan = createIntegrationExecutionPlan({ ...planInput, finalizationCandidateId: candidate.candidateId,
      repairAuthorization: { repairId: `reverify-${candidate.candidateId}`, authorizationDigest: candidate.inputDigest,
        sourceOperationId: operation.intent.operationId }, integrationResult: null });
    const owner = { ownerId: `batch-reverify-${candidate.candidateId}`, ownerVersion: 1 };
    const resourceSet = normalizeFeatureResourceSet({ projectId: request.projectId, resources: [
      { kind: 'feature_code_shared', key: 'feature-code' }, { kind: 'worktree_write_exclusive', key: `worktree:${plan.integrationId}` },
    ] });
    const held = () => {
      current();
      const leases = atomic.transact('BatchReverification.leases', () => resources.listOwnerInTransaction(request.projectId, owner));
      assertIntegrationResourceFence({ projectId: request.projectId, integrationId: plan.integrationId, ...owner, resourceSet, leases }, now());
    };
    const recheckIntent = { ...operation.intent, operationId: recheckPlan.integrationId, integrationPlan: recheckPlan,
      ownerId: owner.ownerId, expectedHead: facts.head, candidateTree: facts.tree,
      expectedFeatureRevision: initial.members.find(member => member.feature.id === operation.intent.featureId)!.feature.revision,
      budgetSnapshot: { ...operation.intent.budgetSnapshot, batchCandidateId: candidate.candidateId,
        reverification: { sourceCandidateId: source.candidateId, sourceCandidateRevision: source.revision,
          sourceOperationId: operation.intent.operationId, sourceOperationRevision: operation.revision } } };
    atomic.transact('BatchReverification.acquire', tx => {
      current(); resources.acquireInTransaction({ resourceSet, owner, leaseUntilUtcMs: initial.batch.deadlineAtUtcMs });
      tx.registerGitOperation(recheckIntent);
    });
    const processes: CommandProcessPort = { async start(input, confirm, signal) {
      held();
      const handle = await options.processes.start(input, async identity => {
        session.transactWrite('BatchReverification.process', () => db.prepare('INSERT INTO batch_delivery_processes(project_id,operation_id,launch_id,process_identity,created_at) VALUES(?,?,?,?,?)')
          .run(request.projectId, recheckPlan.integrationId, identity.launchId, JSON.stringify(identity), now()));
        held(); return confirm(identity);
      }, signal);
      void handle.stopped.then(stop => { if (stop.confirmed && session.isOpen()) session.transactWrite('BatchReverification.stop', () =>
        db.prepare('UPDATE batch_delivery_processes SET stopped=1 WHERE project_id=? AND operation_id=? AND launch_id=?')
          .run(request.projectId, recheckPlan.integrationId, handle.identity.launchId)); }).catch(() => {});
      return handle;
    } };
    try {
      held();
      await prepareIntegrationDependencies({ workspace: original.path, stagingRoot: join(options.dataRoot, 'dependency-staging'),
        checkKeys: source.verificationScope,
        candidates: [initial.binding.canonicalPath, ...initial.members.map(member => member.operation.intent.worktreePath)],
        assertCurrent: async () => { outside(); held(); } });
      const workspace = { ...original, ...owner, plan: recheckPlan, currentHead: facts.head,
        facts: { ...facts, statusPorcelain: '', unresolvedPaths: [] } };
      const verified = await createNodeIntegrationVerificationExecutor({ processes, artifacts: options.artifacts, files: options.files,
        publisher: options.publisher, inspector: gitAdapters.createWorkspaceInspector({ authorizedRoots: [options.dataRoot], integrationRepair: true,
          processes, confirmProcessIdentity: confirmRead }), driverFor: () => gitAdapters.createGitCommitDriver({ processes, signal: options.signal, confirmProcessIdentity: confirmRead }),
        authorize: async () => { held(); return { deadlineUtcMs: initial.batch.deadlineAtUtcMs,
          bindingId: initial.binding.id, bindingRevision: initial.binding.bindingRevision }; },
        confirmProcessIdentity: async (_input, identity) => confirmRead(identity),
        resolveCwd: async (root, ref) => { if (ref === null) return root;
          const resolved = await createBaselineWorkspaceReader().resolveContainedCwd(root, ref);
          if (resolved.status !== 'inside') fail('verification_cwd_invalid'); return resolved.canonicalPath; },
        resolveEnvironment: ref => { if (ref !== null) fail('verification_environment_unavailable'); return {}; },
        assertOutsideTransaction: outside, nowUtcMs: now, signal: options.signal,
      }).start({ projectId: request.projectId, operationId: recheckPlan.integrationId,
        sourcePlanId: String(operation.intent.budgetSnapshot?.sourcePlanId), targetBaseline: plan.target.baseCommit,
        inputDigest: recheckPlan.inputDigest, workspace, plan: initial.policy, targets: source.verificationScope });
      if (!verified.stopped || !await stopped(recheckPlan.integrationId)) fail('integration_stop_unconfirmed');
      held(); await options.prove(initial);
      const content = Buffer.from(JSON.stringify({ sourceCandidate: source, sourceOperationId: operation.intent.operationId,
        sourceOperationRevision: operation.revision, candidateId: candidate.candidateId, testedCommit: facts.head,
        testedTree: facts.tree, verificationScope: source.verificationScope, verification: verified }));
      const proof = await options.publisher.publishArtifact({ projectId: request.projectId, kind: 'batch-reverification', mediaType: 'application/json',
        locator: `batch-reverification/${candidate.candidateId}/${randomUUID()}.json`, expectedHash: createHash('sha256').update(content).digest('hex'), content: [content] });
      const after = await inspector.inspect(baseline);
      if (after.repository.headCommit !== facts.head || after.statusPorcelainBase64 !== '' || after.codeDigest !== before.codeDigest) fail('integration_workspace_changed');
      atomic.transact('BatchReverification.result', tx => {
        held();
        const op = tx.getGitOperation(request.projectId, recheckPlan.integrationId);
        tx.finalizeGitOperation({ projectId: request.projectId, operationId: op.intent.operationId, expectedRevision: op.revision,
          status: verified.status === 'passed' ? 'succeeded' : 'failed', actualCommit: facts.head, actualTree: facts.tree,
          exitCode: verified.status === 'passed' ? 0 : 1, durationMs: null, reasonCode: verified.status === 'passed' ? null : 'verification_failed',
          deliveryStatus: 'not_requested', settledAtUtcMs: now(), workspacePreserved: true, recoveryState: 'preserved',
          integrationResult: { commitSha: facts.head, treeSha: facts.tree, inputDigest: recheckPlan.inputDigest,
            integrationId: recheckPlan.integrationId, targetBaseline: plan.target.baseCommit,
            verificationEvidence: { evidenceId: proof.artifact.id, evidenceDigest: proof.artifact.contentHash!,
              planRef: verified.verificationPlan, resultRef: verified.verificationResult } } });
        candidate = candidates.recordIntegrationResult(candidate.candidateId, { status: 'succeeded', commitSha: facts.head, treeSha: facts.tree,
          evidenceId: proof.artifact.id, evidenceDigest: proof.artifact.contentHash!, workspacePreserved: true });
        candidate = candidates.recordVerificationResult(candidate.candidateId, { status: verified.status === 'passed' ? 'passed' : 'failed',
          evidenceId: verified.verificationResult.id, evidenceDigest: verified.verificationResult.digest,
          reason: verified.status === 'passed' ? null : 'verification_failed' });
      });
      return { status: candidate.status, candidate, blockReasons: verified.status === 'passed' ? [] : ['verification_failed'] };
    } catch (error) {
      const confirmed = await stopped(recheckPlan.integrationId);
      atomic.transact('BatchReverification.failure', tx => {
        const op = tx.getGitOperation(request.projectId, recheckPlan.integrationId);
        if (op.status === 'pending') tx.finalizeGitOperation({ projectId: request.projectId, operationId: op.intent.operationId,
          expectedRevision: op.revision, status: confirmed ? 'failed' : 'unknown', actualCommit: facts.head, actualTree: facts.tree,
          exitCode: null, durationMs: null, reasonCode: 'batch_reverification_failed', deliveryStatus: 'not_requested',
          settledAtUtcMs: now(), workspacePreserved: true, recoveryState: 'preserved' });
      });
      if (candidate.status === 'pending_integration') candidate = candidates.recordIntegrationResult(candidate.candidateId,
        { status: confirmed ? 'blocked' : 'unknown', commitSha: null, treeSha: null,
          evidenceId: null, evidenceDigest: null, reason: 'batch_reverification_failed', workspacePreserved: true });
      throw error;
    } finally {
      if (await stopped(recheckPlan.integrationId)) atomic.transact('BatchReverification.release', () => resources.releaseOwnerAfterStopInTransaction(request.projectId, owner));
      else atomic.transact('BatchReverification.quarantine', () => resources.quarantineOwnerInTransaction(request.projectId, owner, 'integration_stop_unconfirmed'));
    }
  } };
}
