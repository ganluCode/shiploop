import { selectTrustedGitAdapters, type TrustedGitAdapters } from './fs/git-adapter-selection.js';
import { randomUUID, createHash } from 'node:crypto';
import { relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { SqliteStorageSession } from './sqlite/session.js';
import { createSqliteBatchDeliveryContext, batchDeliveryFailure as fail, batchDeliveryHash as hash } from './sqlite/batch-delivery-context.js';
import { createSqliteBatchFinalizationCandidateStore } from './sqlite/batch-finalization-candidate-store.js';
import { createSqliteGitIntegrationJournal } from './sqlite/git-integration-journal.js';
import { createSqliteGitOperationStore } from './sqlite/git-operations.js';
import { createSqliteFeatureResourceAccess } from './sqlite/feature-resources.js';
import { normalizeFeatureResourceSet } from '../ports/feature-resources.js';
import { assertIntegrationResourceFence } from '../application/integration-resource-fence.js';
import { createGitAgentRepairRequest, computeGitAgentRepairBaselineDigest } from '../ports/git-agent-repair.js';
import { createGitAgentRuntimeRequest } from '../ports/git-agent-runtime.js';
import { superviseGitAgentRuntime } from '../application/git-agent-runtime-supervision.js';
import { integrationRepairCandidatePaths } from './integration-repair-runtime.js';
import { createControlledGitCommitService } from '../application/controlled-git-commit.js';
import { createIntegrationExecutionPlan } from '../ports/integration-execution-plan.js';
import { verificationCodeIdentity } from '../ports/verification-aggregate.js';
import { createNodeIntegrationCandidateVerificationExecutor, createNodeIntegrationVerificationExecutor } from './integration-verification.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import type { ProductionGitAgentRuntimeFactory, ProductionGitAgentAuthority } from '../ports/git-agent-production.js';
import type { BatchRepairAuthorizationPayload } from '../ports/batch-repair-authorization.js';
import type { RuntimeStrategyV1 } from '../ports/settings-schema.js';
import type { WorkspaceInspection } from '../ports/workspace-inspector.js';
import type { BatchFinalizationRunRequest, BatchFinalizationRunResult, BatchFinalizationPrepareResult } from '../application/batch-leaf-finalization.js';
import type { ArtifactPublisher } from '../application/artifact-publish.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { CommandProcessPort, CommandProcessIdentity } from '../ports/command-process.js';
import type { GitPublicMetadataLock } from '../ports/git-public-metadata-lock.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';

/** A terminal Batch owns a separate repair ledger, never a fabricated Run/dispatch claim. */
export function createBatchRepairExecution(options: {
  gitAdapters?: TrustedGitAdapters;
  session: SqliteStorageSession; dataRoot: string; processes: CommandProcessPort; lock: GitPublicMetadataLock;
  artifacts: ArtifactStore; files: ArtifactFileStore; publisher: ArtifactPublisher;
  runtimeFactory?: ProductionGitAgentRuntimeFactory; nowUtcMs: () => number; signal: AbortSignal;
  assertCanDispatch(): void; prepare(request: BatchFinalizationRunRequest): Promise<BatchFinalizationPrepareResult>;
  prove(current: ReturnType<ReturnType<typeof createSqliteBatchDeliveryContext>['snapshot']>): Promise<unknown>;
}) {
  const gitAdapters = options.gitAdapters ?? selectTrustedGitAdapters();
  const { session, nowUtcMs: now } = options, db = session.database;
  const context = createSqliteBatchDeliveryContext(session);
  let active: CommandTransaction | undefined;
  const atomic = { ...context.atomic, transact<T>(operation: string, fn: (tx: CommandTransaction) => T): T {
    if (active) return fn(active);
    return context.atomic.transact(operation, tx => { active = tx; try { return fn(tx); } finally { active = undefined; } });
  } };
  const candidates = createSqliteBatchFinalizationCandidateStore(session, { nowUtcMs: now });
  const operations = createSqliteGitOperationStore(session, { nowUtcMs: now });
  const resources = createSqliteFeatureResourceAccess(session, { nowUtcMs: now });
  const outside = () => { if (db.inTransaction) throw new TypeError('Batch repair I/O inside transaction'); };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  return { async run(request: BatchFinalizationRunRequest): Promise<BatchFinalizationRunResult> {
    options.assertCanDispatch(); options.signal.throwIfAborted();
    if (!options.runtimeFactory) fail('git_agent_driver_unavailable');
    const grant = db.prepare('SELECT material,result,operation_id FROM batch_delivery_repair_authorizations WHERE project_id=? AND authorization_id=?')
      .get(request.projectId, request.repairAuthorizationId!) as { material: string; result: string; operation_id: string } | undefined;
    if (!grant) fail('repair_authorization_missing');
    const material = JSON.parse(grant.material) as { payload: BatchRepairAuthorizationPayload; strategy: RuntimeStrategyV1;
      contextDigest: string; operationDigest: string; observationDigest: string; inspection: WorkspaceInspection };
    const payload = material.payload, repairId = request.repairAuthorizationId!;
    const executionDeadline = Math.min(payload.budget.deadlineUtcMs, now() + payload.budget.remainingRuntimeMs);
    const initial = context.snapshot(request.projectId, request.batchId);
    if (payload.batchId !== request.batchId || payload.phaseId !== request.phaseId || hash(initial) !== material.contextDigest
      || request.expectedBatchRevision !== initial.batch.revision) fail('repair_context_changed');
    const source = operations.getGitOperation(request.projectId, grant.operation_id);
    const plan = source.intent.integrationPlan;
    if (!plan || source.status !== 'failed' || source.intentDigest !== material.operationDigest) fail('source_identity_changed');
    const { schemaVersion: _schema, integrationId: _integration, inputDigest: _digest, status: _status, ...planInput } = plan;
    const journal = createSqliteGitIntegrationJournal(session, { nowUtcMs: now });
    const observation = atomic.transact('BatchRepair.source', tx => journal.read(tx, request.projectId, grant.operation_id));
    if (!observation?.workspace || hash(observation) !== material.observationDigest) fail('repair_workspace_changed');
    const original = observation.workspace;
    const owner = { ownerId: original.ownerId, ownerVersion: original.ownerVersion };
    const resourceSet = normalizeFeatureResourceSet({ projectId: request.projectId, resources: [
      { kind: 'feature_code_shared', key: 'feature-code' }, { kind: 'worktree_write_exclusive', key: `worktree:${plan.integrationId}` } ] });
    function event(key: string, value: object) {
      session.transactWrite('BatchRepair.event', () => db.prepare('INSERT INTO batch_repair_events(id,project_id,authorization_id,event_key,payload,created_at) VALUES(?,?,?,?,?,?)')
        .run(randomUUID(),request.projectId, repairId, key, JSON.stringify(value), now()));
    }
    function readEvent(key: string) {
      return db.prepare('SELECT payload FROM batch_repair_events WHERE project_id=? AND authorization_id=? AND event_key=?')
        .get(request.projectId, repairId, key) as {payload:string}|undefined;
    }
    const previous = readEvent('claim');
    if (previous) {
      const claimed = JSON.parse(previous.payload) as {commandId:string;candidateId:string};
      if (claimed.commandId !== request.commandId) fail('repair_already_consumed');
      const candidate = candidates.read(request.projectId, request.batchId, request.commandId);
      if (!readEvent('finished') || !candidate) fail('reconciliation_required');
      return { status: candidate.status, blockReasons: candidate.status === 'ready_for_phase_approval' ? [] : ['batch_repair_failed'], candidate };
    }
    const before = material.inspection;
    const { headCommit: _head, ...baseline } = before.repository;
    function current() {
      options.assertCanDispatch(); options.signal.throwIfAborted();
      const fresh = active ? context.read(active, request.projectId, request.batchId) : context.snapshot(request.projectId, request.batchId);
      if (now() >= executionDeadline) fail('budget_exhausted');
      if (hash(fresh) !== material.contextDigest) fail('repair_context_changed');
      const old = db.prepare('SELECT revision,status FROM phase_delivery_candidates WHERE project_id=? AND id=?')
        .get(request.projectId, payload.candidateId) as {revision:number;status:string}|undefined;
      if (!old || old.revision !== payload.expectedCandidateRevision || old.status !== 'blocked') fail('stale_revision');
    }
    await options.prove(initial);
    const confirm = async (identity: CommandProcessIdentity) => {
      current();
      session.transactWrite('BatchRepair.process', () => db.prepare('INSERT INTO batch_delivery_processes(project_id,operation_id,launch_id,process_identity,created_at) VALUES(?,?,?,?,?)')
        .run(request.projectId, source.intent.operationId, identity.launchId, JSON.stringify(identity), now()));
      return { launchId: identity.launchId };
    };
    const confirmRead = async (identity: CommandProcessIdentity) => ({ launchId: identity.launchId });
    const inspector = gitAdapters.createWorkspaceInspector({ authorizedRoots: [options.dataRoot], processes: options.processes,
      integrationRepair: true, confirmProcessIdentity: confirmRead });
    const observedBefore = await inspector.inspect(baseline);
    if (integrationRepairCandidatePaths(before, observedBefore, []).length || before.codeDigest !== observedBefore.codeDigest
      || before.statusPorcelainBase64 !== observedBefore.statusPorcelainBase64) fail('repair_workspace_changed');
    const prepared = await options.prepare(request);
    if (!prepared.candidate) return { status: 'blocked', blockReasons: prepared.blockReasons, candidate: null };
    let candidate = prepared.candidate;
    const attemptId = randomUUID(), invocationId = randomUUID(), hostInstanceId = `batch-repair-${randomUUID()}`;
    atomic.transact('BatchRepair.claim', () => {
      current();
      if (readEvent('claim')) fail('repair_already_consumed');
      if (db.prepare('SELECT launch_id FROM batch_delivery_processes WHERE project_id=? AND operation_id=? AND stopped=0 LIMIT 1')
        .get(request.projectId, source.intent.operationId)) fail('integration_stop_unconfirmed');
      resources.acquireInTransaction({ resourceSet, owner, leaseUntilUtcMs: payload.budget.deadlineUtcMs });
      db.prepare('INSERT INTO batch_repair_events(id,project_id,authorization_id,event_key,payload,created_at) VALUES(?,?,?,?,?,?)')
        .run(randomUUID(),request.projectId, repairId, 'claim', JSON.stringify({ commandId: request.commandId, candidateId: candidate.candidateId,
          attemptId, invocationId, owner, hostInstanceId, budget: payload.budget }), now());
    });
    const held = () => {
      current();
      const leases = atomic.transact('BatchRepair.held', () => resources.listOwnerInTransaction(request.projectId, owner));
      assertIntegrationResourceFence({ projectId: request.projectId, integrationId: plan.integrationId,
        ownerId: owner.ownerId, ownerVersion: owner.ownerVersion, resourceSet, leases }, now());
      return leases;
    };
    let runtimeStopConfirmed = false;
    async function stopped() {
      if (!runtimeStopConfirmed) return false;
      const rows = db.prepare('SELECT launch_id,process_identity FROM batch_delivery_processes WHERE project_id=? AND operation_id=? AND stopped=0')
        .all(request.projectId, source.intent.operationId) as {launch_id:string;process_identity:string}[];
      for (const row of rows) {
        if (!options.processes.recoverStop || !(await options.processes.recoverStop(JSON.parse(row.process_identity))).confirmed) return false;
        session.transactWrite('BatchRepair.stop', () => db.prepare('UPDATE batch_delivery_processes SET stopped=1 WHERE project_id=? AND operation_id=? AND launch_id=?')
          .run(request.projectId, source.intent.operationId, row.launch_id));
      }
      return true;
    }
    async function publish(kind: string, value: object) {
      const bytes = Buffer.from(JSON.stringify(value));
      const ref = await options.publisher.publishArtifact({ projectId: request.projectId, kind, mediaType: 'application/json',
        locator: `batch-repair/${repairId}/${randomUUID()}/${kind}.json`, expectedHash: sha(bytes.toString()), content: [bytes] });
      return { id: ref.artifact.id, digest: ref.artifact.contentHash! };
    }
    try {
      const intent = JSON.stringify({ source: source.intent, writablePaths: payload.writablePaths, verification: initial.policy });
      const evidence = JSON.stringify(observation);
      const intentRef = await publish('batch-repair-intent', JSON.parse(intent));
      const evidenceRef = await publish('batch-repair-failure', observation);
      const target = { repoIdentity: plan.target.repoIdentity, baselineCommitSha: plan.target.baseCommit };
      const authorization = createGitAgentRepairRequest({ projectId: request.projectId, phaseId: plan.phaseId, parentBatchId: request.batchId,
        featureId: plan.successorFeatureId, runId: plan.runId, repairId, commandId: request.commandId,
        source: { projectId: request.projectId, phaseId: plan.phaseId, parentBatchId: request.batchId, featureId: plan.successorFeatureId,
          runId: plan.runId, integrationId: plan.integrationId, operationId: source.intent.operationId, operationType: 'integration',
          operationDigest: source.intentDigest, failureKind: 'conflict', evidenceId: evidenceRef.id, evidenceDigest: evidenceRef.digest, inputDigest: plan.inputDigest },
        target: { ...target, baselineDigest: computeGitAgentRepairBaselineDigest(target) },
        workspace: { workspaceId: original.workspaceId, workspaceDigest: hash(before) }, conflictFiles: payload.writablePaths,
        writablePaths: payload.writablePaths, intent: { intentId: intentRef.id, digest: intentRef.digest },
        verification: { strategyId: source.intent.operationId, digest: hash(initial.policy) },
        budget: { ...payload.budget, deadlineUtcMs:executionDeadline, remainingAttempts: 1, remainingRuntimeMs: executionDeadline - now() } }, {nowUtcMs:now()});
      const runtimeRequest = createGitAgentRuntimeRequest({ authorization, claim: { projectId: request.projectId, repairId, attemptId,
        ownerId: owner.ownerId, hostInstanceId, authorizationVersion: owner.ownerVersion }, invocationId, executionVersion: owner.ownerVersion });
      const checkRequest = (request: typeof runtimeRequest) => { held(); if (!isDeepStrictEqual(request, runtimeRequest)) fail('runtime_request_identity_mismatch'); };
      const authority: ProductionGitAgentAuthority = {
        async assertCurrent(request) { checkRequest(request); },
        async resolve(request) {
          checkRequest(request);
          const inspection = await inspector.inspect(baseline);
          if (integrationRepairCandidatePaths(before, inspection, []).length) fail('repair_workspace_changed');
          const cwd = relative(options.dataRoot, baseline.canonicalPath);
          if (!cwd || cwd.startsWith('..')) fail('repair_workspace_changed');
          return { requestDigest: request.requestDigest, strategy: { ...material.strategy,
            credentialRef: material.strategy.credentialRef ?? `credential://pi/${material.strategy.provider}` },
            cwd: { root: 'managed-work', relativePath: cwd }, workspaceRoots: { 'managed-work': options.dataRoot },
            locale: initial.settings.locale ?? 'en-US', intent, evidence, maxRequests: 80 };
        },
        async confirmProcess(identity, request) { checkRequest(request); return confirm(identity); },
        async inspectCandidate(request) { checkRequest(request); return integrationRepairCandidatePaths(before, await inspector.inspect(baseline), payload.writablePaths); },
        async record(record) {
          if (record.requestDigest !== runtimeRequest.requestDigest || !isDeepStrictEqual(record.execution, runtimeRequest.execution)) fail('runtime_record_identity_mismatch');
          await publish('batch-repair-runtime', record);
        },
      };
      const completion = await superviseGitAgentRuntime(options.runtimeFactory(authority), runtimeRequest,
        { timeoutMs: authorization.budget.remainingRuntimeMs, signal: options.signal });
      event('runtime-result', completion);
      runtimeStopConfirmed = !completion.isolated;
      if (!await stopped()) fail('integration_stop_unconfirmed');
      event('runtime-stopped', { confirmed: true });
      if (!completion.candidateDelivered) fail(completion.result.failure?.code ?? 'repair_runtime_failed');
      const after = await inspector.inspect(baseline);
      const changed = integrationRepairCandidatePaths(before, after, payload.writablePaths);
      if (!changed.length || after.conflictMarkerPaths?.length !== 0) fail('candidate_not_ready');
      const processes: CommandProcessPort = { recoverStop: options.processes.recoverStop, async start(input, commit, signal) {
        held(); return options.processes.start({...input,timeoutMs:Math.min(input.timeoutMs,executionDeadline-now())}, async identity => { await confirm(identity); return commit(identity); }, signal);
      } };
      const driver = gitAdapters.createGitCommitDriver({ processes, signal: options.signal, confirmProcessIdentity: confirmRead });
      const git = driver.open(baseline, held);
      const beforeFacts = await git.facts();
      const mergeParents = await git.mergeHeads!();
      if (mergeParents.length !== 1 || !plan.predecessors.some(p => p.delivery?.commitSha === mergeParents[0])) fail('merge_parent_changed');
      const verificationOptions = { processes, artifacts: options.artifacts, files: options.files, publisher: options.publisher,
        driverFor: () => driver, inspector,
        authorize: async () => { held(); return { deadlineUtcMs: executionDeadline, bindingId: initial.binding.id, bindingRevision: initial.binding.bindingRevision }; },
        confirmProcessIdentity: async (_input: unknown, identity: CommandProcessIdentity) => confirmRead(identity),
        resolveCwd: async (root: string, ref: string | null) => { if (ref === null) return root;
          const resolved = await createBaselineWorkspaceReader().resolveContainedCwd(root, ref);
          if (resolved.status !== 'inside') fail('verification_cwd_invalid'); return resolved.canonicalPath; },
        resolveEnvironment: (ref: string | null) => { if (ref !== null) fail('verification_environment_unavailable'); return {}; },
        assertOutsideTransaction: outside, nowUtcMs: now, signal: options.signal };
      const resolvedWorkspace = { ...original, facts: { ...beforeFacts, statusPorcelain: Buffer.from(after.statusPorcelainBase64, 'base64').toString(), unresolvedPaths: [] } };
      const checked = await createNodeIntegrationCandidateVerificationExecutor(verificationOptions,
        { operationId: source.intent.operationId, inputDigest: plan.inputDigest, inspection: after }).start({ projectId: request.projectId,
          operationId: source.intent.operationId, sourcePlanId: String(source.intent.budgetSnapshot?.sourcePlanId), targetBaseline: plan.target.baseCommit,
          inputDigest: plan.inputDigest, workspace: resolvedWorkspace, plan: initial.policy, targets: initial.policy.selectedCheckKeys });
      if (checked.status !== 'passed' || !checked.stopped || !await stopped()) fail('verification_failed');
      const repairPlan = createIntegrationExecutionPlan({ ...planInput, repairAuthorization: { repairId,
        authorizationDigest: authorization.authorizationDigest, sourceOperationId: source.intent.operationId }, integrationResult: null });
      const resourceIdentity = { projectId: request.projectId, attemptId, owner: owner.ownerId, hostInstanceId, executionVersion: owner.ownerVersion };
      const binding = { repairId, authorizationDigest: authorization.authorizationDigest, sourceOperationId: source.intent.operationId,
        sourceInputDigest: plan.inputDigest, repairAttemptId: attemptId, repairOwnerId: owner.ownerId, repairOwnerVersion: owner.ownerVersion,
        parents: [beforeFacts.head, ...mergeParents], verification: { planRef: checked.verificationPlan, resultRef: checked.verificationResult } };
      const commitAuthorization = { intent: { ...source.intent, operationId: repairPlan.integrationId, operationType: 'integration_commit' as const,
        expectedFeatureRevision: initial.members.find(member=>member.feature.id===source.intent.featureId)!.feature.revision,
        integrationPlan: repairPlan, expectedHead: beforeFacts.head, codeDigest: verificationCodeIdentity(after).codeDigest,
        verificationRefs: [{ kind: 'artifact' as const, ...checked.verificationPlan }, { kind: 'verification_result' as const, ...checked.verificationResult }],
        ownerId: owner.ownerId, hostInstanceId, budgetSnapshot: { ...source.intent.budgetSnapshot, gitAgentRepair: binding } },
        baseline, resourceIdentity, allowedPaths: [...new Set([...await git.stagedPaths(), ...changed])].sort(),
        verificationPassed: true, approvalCurrent: true, finalApprovalCurrent: true, commitAuthorized: true };
      const committed = await createControlledGitCommitService({ operations, inspector, driver, lock: options.lock,
        resources: { read() { throw new Error('Batch repair requires integration fence'); } },
        integrationResources: { read() { return { integrationId: plan.integrationId, ownerVersion: owner.ownerVersion, resourceSet,
          identity: resourceIdentity, invocationId: null, processIdentity: null, leases: held() }; }, verifyStopped: stopped },
        stopVerifier: { async verify() { return null; }, inspect() { throw new Error('integration fence required'); } },
        readAuthorization: () => { held(); return commitAuthorization; }, transact: fn => atomic.transact('BatchRepair.commit', fn), nowMs: now,
        excludedPaths: ['.shiploop'], signal: options.signal }).commit({ projectId: request.projectId, operationId: repairPlan.integrationId });
      if (committed.status !== 'succeeded' || !committed.actualCommit || !committed.actualTree) fail('integration_commit_failed');
      event('repair-commit', { operationId: committed.intent.operationId, commitSha: committed.actualCommit });
      const facts = await git.facts();
      const clean = await inspector.inspect(baseline);
      if (clean.statusPorcelainBase64 !== '') fail('integration_workspace_changed');
      // Reconcile the repaired merge step from real parents, then continue the frozen merge order.
      const repairedFeature = plan.predecessors.find(p => p.delivery?.commitSha === mergeParents[0])!.featureId;
      const workspace = { ...original, status: 'ready' as const, currentHead: facts.head,
        steps: [...original.steps, { ordinal: original.steps.length + 1, featureId: repairedFeature, inputSha: mergeParents[0]!,
          parentBefore: beforeFacts.head, parents: facts.parents, commitSha: facts.head, treeSha: facts.tree, status: 'succeeded' as const }],
        facts: { head:facts.head,tree:facts.tree,parents:facts.parents,statusPorcelain: '', unresolvedPaths: [] } };
      const merger = gitAdapters.createIntegrationGitWorkspace({ commandProcess: processes, metadataLock: options.lock, confirmProcessIdentity: confirmRead });
      const resumed = await merger.resume!({ plan, integrationPath: workspace.path, owner, gitIdentity: original.gitIdentity,
        signal: options.signal, beforeWrite: held }, workspace);
      if (resumed.status !== 'ready' || !resumed.workspace) fail(resumed.reason ?? 'repair_resume_failed');
      const merged = await merger.merge(resumed.workspace);
      if (merged.status !== 'succeeded' || !merged.workspace) fail(merged.reason ?? 'integration_pending');
      const final = merged.workspace;
      const verified = await createNodeIntegrationVerificationExecutor(verificationOptions).start({ projectId: request.projectId,
        operationId: source.intent.operationId, sourcePlanId: String(source.intent.budgetSnapshot?.sourcePlanId),
        targetBaseline: plan.target.baseCommit, inputDigest: plan.inputDigest, workspace: final, plan: initial.policy, targets: initial.policy.selectedCheckKeys });
      if (verified.status !== 'passed' || !verified.stopped || !await stopped()) fail('verification_failed');
      await options.prove(initial); held();
      for (const leaf of candidate.leaves) if (!await git.isAncestor(leaf.commitSha, final.currentHead)) fail('ancestor_not_verified');
      const proof = await publish('batch-repair-composition', { authorizationId: repairId, sourceOperationId: source.intent.operationId,
        repairOperationId: committed.intent.operationId, workspace: final, verification: verified });
      // A new operation and candidate preserve the original failed facts unchanged.
      atomic.transact('BatchRepair.finalize', tx => {
        held();
        const finalPlan = createIntegrationExecutionPlan({ ...planInput, repairAuthorization: { repairId: `composed-${repairId}`,
          authorizationDigest: authorization.authorizationDigest, sourceOperationId: source.intent.operationId }, integrationResult: null });
        const op = tx.registerGitOperation({ ...source.intent, operationId: finalPlan.integrationId, integrationPlan: finalPlan, expectedHead: final.currentHead,
          candidateTree: final.facts.tree, codeDigest: hash(final.facts), expectedFeatureRevision: initial.members.find(member=>member.feature.id===source.intent.featureId)!.feature.revision,
          budgetSnapshot: { ...source.intent.budgetSnapshot, batchCandidateId: candidate.candidateId, repairAuthorizationId: repairId } }).operation;
        tx.finalizeGitOperation({ projectId: request.projectId, operationId: op.intent.operationId, expectedRevision: op.revision,
          status: 'succeeded', actualCommit: final.currentHead, actualTree: final.facts.tree, exitCode: 0, durationMs: null,
          reasonCode: null, deliveryStatus: 'not_requested', settledAtUtcMs: now(), workspacePreserved: true, recoveryState: 'preserved',
          integrationResult:{commitSha:final.currentHead,treeSha:final.facts.tree,inputDigest:finalPlan.inputDigest,
            integrationId:finalPlan.integrationId,targetBaseline:finalPlan.target.baseCommit,
            verificationEvidence:{evidenceId:proof.id,evidenceDigest:proof.digest,planRef:verified.verificationPlan,resultRef:verified.verificationResult}} });
      });
      candidate = candidates.recordIntegrationResult(candidate.candidateId, { status: 'succeeded', commitSha: final.currentHead,
        treeSha: final.facts.tree, evidenceId: proof.id, evidenceDigest: proof.digest, workspacePreserved: true });
      candidate = candidates.recordVerificationResult(candidate.candidateId, { status: 'passed', evidenceId: verified.verificationResult.id,
        evidenceDigest: verified.verificationResult.digest });
      event('finished', { status: 'succeeded', candidateId: candidate.candidateId, usage: completion.result.usage });
      return { status: candidate.status, blockReasons: [], candidate };
    } catch (error) {
      const reason = error && typeof error === 'object' && 'details' in error ? String((error as {details?:{reason?:unknown}}).details?.reason ?? 'batch_repair_failed') : 'batch_repair_failed';
      const confirmed = await stopped().catch(()=>false);
      if (candidate.status === 'pending_integration') candidate = candidates.recordIntegrationResult(candidate.candidateId,
        { status: confirmed ? 'blocked' : 'unknown', commitSha: null, treeSha: null, evidenceId: null, evidenceDigest: null, reason, workspacePreserved: true });
      else if(candidate.status==='awaiting_verification') candidate=candidates.recordVerificationResult(candidate.candidateId,
        {status:confirmed?'failed':'inconclusive',evidenceId:null,evidenceDigest:null,reason});
      event('finished', { status: confirmed ? 'blocked' : 'unknown', reason, candidateId: candidate.candidateId });
      throw error;
    } finally {
      if (await stopped().catch(()=>false)) atomic.transact('BatchRepair.release', () => resources.releaseOwnerAfterStopInTransaction(request.projectId, owner));
      else atomic.transact('BatchRepair.quarantine', () => resources.quarantineOwnerInTransaction(request.projectId, owner, 'integration_stop_unconfirmed'));
    }
  } };
}
