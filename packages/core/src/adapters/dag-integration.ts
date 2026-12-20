import { selectTrustedGitAdapters } from './fs/git-adapter-selection.js';
import type { TrustedGitAdapters } from './fs/git-adapter-selection.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, realpath, readFile, readdir } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stableStringify } from '../ports/feature-plan.js';
import { debugEvent, debugSpan } from '../application/execution-debug.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import type { ArtifactFileStore } from '../ports/artifact-files.js';
import type { ArtifactPublisher } from '../application/artifact-publish.js';
import type { CommandProcessPort, CommandProcessIdentity } from '../ports/command-process.js';
import type { GitPublicMetadataLock } from '../ports/git-public-metadata-lock.js';
import type { CommandTransaction } from '../ports/atomic-commands.js';
import type { IntegrationExecutionObservation } from '../ports/git-integration-journal.js';
import type { IntegrationVerificationExecutionInput } from '../ports/integration-verification.js';
import { createSqliteDagIntegrationContext, integrationFailure, integrationHash, integrationContextDigest } from './sqlite/dag-integration-context.js';
import { createSqliteGitIntegrationJournal } from './sqlite/git-integration-journal.js';
import { createIntegrationPlan } from '../ports/integration-plan.js';
import { createIntegrationExecutionPlan, computeCoveredInputDigest } from '../ports/integration-execution-plan.js';
import { createDeterministicIntegrationService } from '../application/deterministic-integration.js';
import { createGitIntegrationReconciliationService } from '../application/git-integration-reconciliation.js';
import { createIntegrationVerificationService, validateExecutionResult, oldIntegrationResult } from '../application/integration-verification.js';
import { createSqliteIntegrationReverificationStore } from './sqlite/integration-reverification-store.js';
import { createIntegrationGitRecoveryReader } from './fs/recovery-git-reader.js';
import { createProbeProcessAdapter } from './process/probe-process.js';
import { createNodeIntegrationVerificationExecutor } from './integration-verification.js';
import { createArtifactVerifier } from '../application/artifact-verify.js';
import { verifyStoredVerificationOutputs } from '../application/verification-output-evidence.js';
import { createSqliteVerificationStore } from './sqlite/verification-store.js';
import { normalizeFeatureResourceSet } from '../ports/feature-resources.js';
import { createBaselineWorkspaceReader } from './fs/baseline-workspace.js';
import { readRunExecutionBaseline } from './sqlite/run-execution-baseline.js';
import { createSqliteIntegrationRepairAuthorizations } from './sqlite/integration-repair-authorizations.js';
import { validateGitAgentRepairRequest, createGitAgentRepairRequest, computeGitAgentRepairBaselineDigest } from '../ports/git-agent-repair.js';
import type { IntegrationRepairFence } from '../ports/integration-repair-authorization.js';
import type { ProductionGitAgentRuntimeFactory, ProductionGitAgentAuthority } from '../ports/git-agent-production.js';
import type { RuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';
import { createStaticRuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';
import { createIntegrationRepairContextService } from './integration-repair-context.js';
import type { IntegrationRepairContextReceipt } from '../ports/integration-repair-context.js';
import { resolveWorkflowLocale } from '../ports/locale.js';
import { createSqliteIntegrationRepairAttempts } from './sqlite/integration-repair-attempts.js';
import { createIntegrationRepairRuntimeAuthority, assertIntegrationRepairRetryWorkspace } from './integration-repair-runtime.js';
import { createIntegrationRepairConsumer, type IntegrationRepairConsumeResult } from '../application/integration-repair-consumer.js';
import type { IntegrationRepairAttemptClaim } from '../ports/integration-repair-attempt.js';
import { createNodeIntegrationCandidateVerificationExecutor } from './integration-verification.js';
import { createSqliteIntegrationRepairCandidates } from './sqlite/integration-repair-candidates.js';
import { createSqliteIntegrationRepairVerifications } from './sqlite/integration-repair-verifications.js';
import { createSqliteGitOperationStore } from './sqlite/git-operations.js';
import { gitAgentIntegrationCommitPlan } from '../ports/git-agent-integration-commit.js';
import { createIntegrationRepairFinalizationService } from '../application/integration-repair-finalization.js';
import { createSqliteExecutionSlotAccess } from './sqlite/execution-slots.js';
import { resolveApprovedBatchConcurrency } from '../ports/feature-dispatch.js';
import { repairedIntegrationStep } from '../application/integration-repaired-step.js';
import { prepareIntegrationDependencies } from './fs/integration-dependencies.js';
import { completedIntegrationRepairStep } from './sqlite/integration-repair-retry.js';

export function assembleDagIntegration(options: {
  gitAdapters?: TrustedGitAdapters;
  session: SqliteStorageSession; dataRoot: string; artifacts: ArtifactStore; files: ArtifactFileStore;
  publisher: ArtifactPublisher; processes: CommandProcessPort; lock: GitPublicMetadataLock;
  runtimeFactory?: ProductionGitAgentRuntimeFactory;
  capabilityCatalog?: RuntimeCapabilityCatalog;
  assertCanDispatch(): void; wake(): void; nowUtcMs?: () => number;
}) {
  const gitAdapters = options.gitAdapters ?? selectTrustedGitAdapters();
  const { session } = options, db = session.database, now = options.nowUtcMs ?? Date.now;
  if (typeof options.processes.recoverStop !== 'function') throw new TypeError('Integration requires supervised process recovery');
  const context = createSqliteDagIntegrationContext(session, { nowUtcMs: now }), atomic = context.atomic;
  const journal = createSqliteGitIntegrationJournal(session, { nowUtcMs: now });
  const artifacts = createArtifactVerifier({ artifacts: options.artifacts, files: options.files, limits: { maxReadBytes: 16_000_000 } });
  const verificationStore = createSqliteVerificationStore(session, { nowUtcMs: now });
  const repairAuthorizations = createSqliteIntegrationRepairAuthorizations(session, { nowUtcMs: now });
  const reverifications = createSqliteIntegrationReverificationStore(session);
  const hostOwner = randomUUID();
  const pending = new Map<string,Promise<void>>();
  const diagnosticDigests = new Map<string, string>();
  const projectTails = new Map<string, Promise<void>>();
  const pendingRepairContexts = new Map<string,Promise<IntegrationRepairContextReceipt>>();
  const pendingRepairConsumers = new Map<string,Promise<IntegrationRepairConsumeResult>>();
  let accepting = true, scanPromise: Promise<void> | undefined;
  function outside() { if (db.inTransaction) throw new TypeError('integration I/O inside SQLite write transaction'); }
  function readAuth(projectId:string, operationId:string) {
    return atomic.transact('DagIntegration.authorize', tx => { options.assertCanDispatch(); return context.authorize(tx,projectId,operationId); });
  }
  function processPort(projectId:string,operationId:string):CommandProcessPort {
    return { recoverStop: options.processes.recoverStop, async start(request,confirm,signal) {
      outside(); readAuth(projectId,operationId);
      const handle=await options.processes.start(request,async identity=>{
        atomic.transact('DagIntegration.confirmProcess',tx=>{
          context.authorize(tx,projectId,operationId);
          db.prepare(`INSERT INTO integration_processes(project_id,operation_id,launch_id,process_identity,created_at) VALUES(?,?,?,?,?)`)
            .run(projectId,operationId,identity.launchId,JSON.stringify(identity),now());
        });
        const receipt=await confirm(identity); readAuth(projectId,operationId); return receipt;
      },signal);
      void handle.stopped.then(stop=>{
        if(stop.confirmed && session.isOpen()) session.transactWrite('DagIntegration.processStopped',()=>{
          db.prepare('UPDATE integration_processes SET stopped=1 WHERE project_id=? AND operation_id=? AND launch_id=?')
            .run(projectId,operationId,handle.identity.launchId);
        });
      }).catch(()=>undefined);
      return handle;
    } };
  }
  function repairContextService(projectId: string, repairId: string) {
    const record = atomic.transact('DagIntegration.repairContextSource',tx=>repairAuthorizations.read(tx,projectId,repairId));
    const operationId = record.request.source.operationId;
    const processes = processPort(projectId,operationId);
    return createIntegrationRepairContextService({session,dataRoot:options.dataRoot,artifacts:options.artifacts,files:options.files,
      publisher:options.publisher,nowUtcMs:now,capabilityCatalog:options.capabilityCatalog ?? createStaticRuntimeCapabilityCatalog([]),
      inspector:gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],processes,integrationRepair:true,
        confirmProcessIdentity:async identity=>({launchId:identity.launchId})}),
      facts(tx,requestedProject,requestedRepair) {
        options.assertCanDispatch();
        if (requestedProject !== projectId || requestedRepair !== repairId) integrationFailure('repair_identity_mismatch');
        const authorization = repairAuthorizations.read(tx,projectId,repairId);
        const auth = context.authorize(tx,projectId,operationId), current = auth.current;
        const request = authorization.request;
        const source = tx.getGitOperation(projectId,operationId), observation = journal.read(tx,projectId,operationId);
        if (source.intentDigest !== request.source.operationDigest || source.intent.runId !== request.runId
          || request.verification.digest !== integrationHash(current.policy)) integrationFailure('repair_context_changed');
        const selected = current.settings.strategies.modelMap.high?.strategy;
        if (!selected) integrationFailure('git_agent_strategy_missing');
        const strategy = {runtime:selected.runtime,provider:selected.provider,model:selected.model,
          ...(selected.credentialRef === undefined ? {} : {credentialRef:selected.credentialRef}),
          ...(selected.endpointRef === undefined ? {} : {endpointRef:selected.endpointRef})};
        const evidence = source.status === 'failed' ? source.receipt : observation;
        if (evidence === null) integrationFailure('repair_evidence_missing');
        const expectedHead = observation?.workspace?.currentHead;
        if (!expectedHead) integrationFailure('repair_workspace_evidence_missing');
        return {authorization,baseline:{repositoryBindingId:current.binding.id,repositoryBindingRevision:current.binding.bindingRevision,
          repoIdentity:current.binding.repoIdentity,canonicalPath:auth.intent.worktreePath,gitCommonDir:current.binding.gitCommonDir!,
          branch:'HEAD',baseCommit:request.target.baselineCommitSha},expectedHead,strategy,locale:resolveWorkflowLocale(current.settings.locale),
          maxRequests:current.settings.policies.piExecution?.value?.maxRequests ?? 10000,
          policyDigest:integrationHash({strategy,locale:current.settings.locale,checks:current.policy,
            execution:current.settings.policies.piExecution?.value ?? null,deliveryPolicyDigest:current.deliveryPolicyDigest}),
          verificationPlan: current.policy,
          evidence:stableStringify(evidence)};
      },
    });
  }
  async function stopped(projectId:string,operationId:string) {
    outside();
    const rows=db.prepare('SELECT launch_id,process_identity FROM integration_processes WHERE project_id=? AND operation_id=? AND stopped=0')
      .all(projectId,operationId) as {launch_id:string;process_identity:string}[];
    for(const row of rows) {
      if(!(await options.processes.recoverStop!(JSON.parse(row.process_identity))).confirmed) return false;
      session.transactWrite('DagIntegration.recoveredStop',()=>db.prepare('UPDATE integration_processes SET stopped=1 WHERE project_id=? AND operation_id=? AND launch_id=?')
        .run(projectId,operationId,row.launch_id));
    }
    return true;
  }
  async function authorizeConflictRepair(input: import('../ports/commands.js').ValidatedIntegrationStartPayload & { projectId: string; expectedRevision: number; commandId: string }) {
    if (!options.runtimeFactory) integrationFailure('git_agent_driver_unavailable');
    const { projectId, operationId } = input;
    const repairId = integrationHash({ domain: 'integration-repair-command', input });
    const previous = db.prepare('SELECT repair_id FROM integration_repair_authorizations WHERE project_id=? AND command_id=?')
      .get(projectId,input.commandId) as {repair_id:string}|undefined;
    if (previous) {
      if (previous.repair_id !== repairId) integrationFailure('idempotency_key_reuse');
      const record = atomic.transact('DagIntegration.repairReplay',tx=>repairAuthorizations.read(tx,projectId,repairId));
      options.wake();
      return {outcome:'repair_authorized' as const,operationId,runId:input.runId,repairId:record.receipt.repairId,runtimeCalled:false};
    }
    if (!await stopped(projectId,operationId)) integrationFailure('stop_unconfirmed');
    const initial = readAuth(projectId,operationId);
    const source = atomic.transact('DagIntegration.repairAdmissionSource',tx=>tx.getGitOperation(projectId,operationId));
    const observation = atomic.transact('DagIntegration.repairAdmissionEvidence',tx=>journal.read(tx,projectId,operationId));
    const workspace = observation?.workspace, plan = source.intent.integrationPlan!;
    if (initial.current.run.id !== input.runId || initial.current.batch.id !== input.batchId
      || initial.current.feature.id !== input.featureId || initial.current.feature.revision !== input.expectedRevision
      || plan.inputDigest !== input.inputDigest) integrationFailure('resolution_identity_changed');
    if (!workspace || observation?.reason !== 'merge_conflict' || !workspace.facts.unresolvedPaths.length
      || workspace.currentHead !== input.resolution!.expectedHead) integrationFailure('merge_conflict_evidence_required');
    const previousRepairs = db.prepare(`SELECT repair_id FROM integration_repair_authorizations
      WHERE project_id=? AND operation_id=? ORDER BY created_at,repair_id`).all(projectId,operationId) as {repair_id:string}[];
    for (const previousRepair of previousRepairs) {
      const authorization = atomic.transact('DagIntegration.retryScope',tx=>repairAuthorizations.read(tx,projectId,previousRepair.repair_id));
      if (completedIntegrationRepairStep(session,authorization.request)) continue;
      const before = await repairContextService(projectId,previousRepair.repair_id).read(projectId,previousRepair.repair_id);
      const inspector = gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],processes:options.processes,
        integrationRepair:true,confirmProcessIdentity:async identity=>({launchId:identity.launchId})});
      const current = await inspector.inspect(before.baseline);
      assertIntegrationRepairRetryWorkspace(before.before,current,authorization.request.writablePaths);
    }
    const paths = [...workspace.facts.unresolvedPaths].sort();
    const evidence = source.status === 'failed' ? source.receipt : observation;
    const evidenceId = source.status === 'failed' ? operationId : (db.prepare(`SELECT id FROM git_integration_observations
      WHERE project_id=? AND operation_id=? ORDER BY sequence DESC LIMIT 1`).get(projectId,operationId) as {id:string}).id;
    const content = Buffer.from(stableStringify({feature:initial.current.feature,plan,conflictFiles:paths,
      verification:initial.current.policy,command:input}));
    const published = await options.publisher.publishArtifact({projectId,kind:'integration-repair-intent',mediaType:'application/json',
      locator:`integrations/repairs/${repairId}/intent.json`,expectedHash:createHash('sha256').update(content).digest('hex'),content:[content]});
    const target = {repoIdentity:source.intent.repoIdentity,baselineCommitSha:source.intent.expectedHead};
    atomic.transact('DagIntegration.authorizeConflictRepair',tx=>{
    // Freeze one transaction timestamp for relative and absolute budget bounds.
    const admittedAt = now();
    const parentDeadline = Math.min(initial.current.deadlineUtcMs, admittedAt + initial.current.run.runTimeLimitMs);
    const deadline = parentDeadline === Infinity ? admittedAt + 3_600_000 : parentDeadline;
    const request = createGitAgentRepairRequest({projectId,phaseId:plan.phaseId,parentBatchId:input.batchId,featureId:input.featureId,
      runId:input.runId,repairId,commandId:input.commandId,
      source:{projectId,phaseId:plan.phaseId,parentBatchId:input.batchId,featureId:input.featureId,runId:input.runId,
        integrationId:plan.integrationId,operationId,operationType:'integration',operationDigest:source.intentDigest,inputDigest:plan.inputDigest,
        failureKind:'conflict',evidenceId,evidenceDigest:integrationHash(evidence)},
      target:{...target,baselineDigest:computeGitAgentRepairBaselineDigest(target)},
      workspace:{workspaceId:plan.integrationId,workspaceDigest:integrationHash({repoIdentity:source.intent.repoIdentity,
        worktreePath:source.intent.worktreePath,inputDigest:plan.inputDigest,baselineCommitSha:source.intent.expectedHead})},
      conflictFiles:paths,writablePaths:paths,intent:{intentId:published.artifact.id,digest:published.artifact.contentHash!},
      verification:{strategyId:operationId,digest:integrationHash(initial.current.policy)},
      budget:{remainingAttempts:1,remainingTokens:initial.current.batch.budgetSnapshot.batch.maxTokenTotal ?? Number.MAX_SAFE_INTEGER,
        remainingRuntimeMs:deadline-admittedAt,deadlineUtcMs:deadline}}, {nowUtcMs:admittedAt});
      const live = context.authorize(tx,projectId,operationId);
      if (integrationContextDigest(live.current)!==integrationContextDigest(initial.current)
        || integrationHash(journal.read(tx,projectId,operationId))!==integrationHash(observation)) integrationFailure('repair_context_changed');
      createSqliteIntegrationRepairAuthorizations(session,{nowUtcMs:()=>admittedAt}).authorize(tx,request,
        {expectedRevision:initial.row.revision,ownerId:initial.row.owner_id,ownerVersion:initial.row.owner_version});
    });
    options.wake();
    return {outcome:'repair_authorized' as const,operationId,runId:input.runId,repairId,runtimeCalled:false};
  }
  async function prepareCheckEnvironment(projectId: string, operationId: string) {
    const initial = readAuth(projectId, operationId);
    const projectRoot = join(options.dataRoot, 'projects', projectId);
    const dependencyCandidates: string[] = [];
    for (const root of [join(projectRoot, 'integrations'), join(projectRoot, 'dependency-cache')]) {
      try {
        const groups = await readdir(root, { withFileTypes: true });
        for (const group of groups) {
          if (!group.isDirectory()) continue;
          const groupPath = join(root, group.name);
          dependencyCandidates.push(groupPath);
          if (root.endsWith('/dependency-cache')) {
            const entries = await readdir(groupPath, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) if (entry.isDirectory()) dependencyCandidates.push(join(groupPath, entry.name));
          }
        }
      } catch { /* Missing cache roots are handled by the dependency preparer. */ }
    }
    await debugSpan('integration.dependencies.prepare', () => prepareIntegrationDependencies({
      workspace: initial.intent.worktreePath, stagingRoot: join(options.dataRoot, 'dependency-staging'),
      checkKeys: initial.current.policy.selectedCheckKeys,
      candidates: [initial.current.binding.canonicalPath, ...initial.current.predecessors.map(parent => parent.operation.intent.worktreePath), ...dependencyCandidates],
      assertCurrent: async () => {
        const live = readAuth(projectId, operationId);
        if (integrationContextDigest(live.current) !== integrationContextDigest(initial.current)) integrationFailure('authorization_changed');
      },
    }));
  }
  function releaseResolvedRepairDispatch(projectId: string, runId: string) {
    atomic.transact('DagIntegration.releaseResolvedRepairDispatch', tx => {
      const run = tx.getExecutionRun(projectId, runId);
      if (!readRunExecutionBaseline(db, run)) integrationFailure('integration_not_verified');
      const rows = db.prepare(`SELECT a.* FROM integration_repair_attempts a JOIN run_dispatch_claims d
        ON d.project_id=a.project_id AND d.id=json_extract(a.dispatch,'$.claimId')
        AND d.claim_version=json_extract(a.dispatch,'$.claimVersion') AND d.owner_id=a.owner_id
        AND d.host_instance_id=a.host_instance_id AND d.state='held'
        WHERE a.project_id=? AND a.run_id=?`).all(projectId, runId) as { attempt_id: string; repair_id: string;
          owner_id: string; host_instance_id: string; execution_version: number }[];
      for (const row of rows) {
        const attempt = createSqliteIntegrationRepairAttempts(session, { nowUtcMs: now }).read(tx, {
          projectId, repairId: row.repair_id, attemptId: row.attempt_id, ownerId: row.owner_id,
          hostInstanceId: row.host_instance_id, executionVersion: row.execution_version,
        });
        if (!attempt.processIdentity || attempt.stoppedAtUtcMs === null || !attempt.output
          || !db.prepare('SELECT 1 FROM integration_processes WHERE project_id=? AND operation_id=? AND launch_id=? AND stopped=1')
            .get(projectId, attempt.operationId, attempt.processIdentity.launchId)) integrationFailure('stop_unconfirmed');
        const batch = tx.getExecutionBatch(projectId, run.batchId);
        createSqliteExecutionSlotAccess(session, { nowUtcMs: now, capacity: resolveApprovedBatchConcurrency(batch.configSnapshot) })
          .releaseInTransaction({ projectId, ...attempt.dispatch, ownerId: attempt.ownerId, hostInstanceId: attempt.hostInstanceId });
        db.prepare(`UPDATE run_dispatch_claims SET state='released',settled_at=?,revision=revision+1,updated_at=?
          WHERE project_id=? AND id=? AND claim_version=? AND owner_id=? AND host_instance_id=? AND state='held'`)
          .run(now(), now(), projectId, attempt.dispatch.claimId, attempt.dispatch.claimVersion, attempt.ownerId, attempt.hostInstanceId);
      }
    });
  }
  async function verifyDeliveries(current:ReturnType<typeof context.snapshot>) {
    outside();
    const processes = createProbeProcessAdapter({ dataRoot: options.dataRoot, processes: options.processes });
    const git=gitAdapters.createGitCommitDriver({processes,confirmProcessIdentity:async identity=>({launchId:identity.launchId})}).open({repositoryBindingId:current.binding.id,
      repositoryBindingRevision:current.binding.bindingRevision,repoIdentity:current.binding.repoIdentity,
      canonicalPath:current.binding.canonicalPath,gitCommonDir:current.binding.gitCommonDir!,branch:'',baseCommit:current.auth.targetBaseline},()=>outside());
    // The source checkout may advance while this authorized DAG is running.
    const facts=await git.facts(current.auth.targetBaseline);
    if(facts.head!==current.auth.targetBaseline) integrationFailure('target_head_drift');
    let canReuseSingle = current.predecessors.length === 1;
    for(const parent of current.predecessors) {
      if(!await git.isAncestor(parent.operation.actualCommit!,parent.operation.actualCommit!)) integrationFailure('input_missing');
      if(!await git.isAncestor(current.auth.targetBaseline,parent.operation.actualCommit!)) {
        const common = await git.mergeBase?.(current.auth.targetBaseline, parent.operation.actualCommit!);
        if (!common || !await git.isAncestor(common, current.auth.targetBaseline)
          || !await git.isAncestor(common, parent.operation.actualCommit!)) integrationFailure('ancestor_not_verified');
        canReuseSingle = false;
      }
      for(const ref of parent.operation.intent.verificationRefs) if(ref.kind==='verification_batch') {
        await verifyStoredVerificationOutputs({verification:verificationStore,artifacts:options.artifacts,files:options.files},current.projectId,ref.id);
      }
      for(const ref of parent.feature.sourceRefs) if(ref.contentHash) {
        const verified=await artifacts.verifyArtifact(current.projectId,ref.artifactId);
        if(verified.kind!=='verified_ready'||verified.contentHash!==ref.contentHash) integrationFailure('input_evidence_changed');
      }
    }
    return { canReuseSingle };
  }
  function quarantine(projectId:string,operationId:string,reason:string) {
    session.transactWrite('DagIntegration.quarantine',()=>{
      const {row}=context.claim(projectId,operationId);
      context.resources.quarantineOwnerInTransaction(projectId,{ownerId:row.owner_id,ownerVersion:row.owner_version},'integration_stop_unconfirmed');
      db.prepare(`UPDATE integration_execution_claims SET admission='quarantined',reason=?,revision=revision+1 WHERE project_id=? AND operation_id=?`)
        .run(reason,projectId,operationId);
    });
  }
  function settleIntegrationSuccessInTransaction(tx: CommandTransaction, projectId: string, operationId: string, expectedRunId: string) {
    const live = context.authorize(tx,projectId,operationId);
    if (live.current.run.id !== expectedRunId) integrationFailure('run_identity_changed');
    const source = tx.getIntegrationPlan(projectId,live.row.source_plan_id);
    const result = source.integrationResult;
    if (source.status!=='integration_passed' || !result?.commitSha || result.operationId!==operationId) integrationFailure('integration_not_verified');
    const existing = db.prepare('SELECT base_commit FROM run_execution_baselines WHERE project_id=? AND run_id=?')
      .get(projectId,live.current.run.id) as {base_commit:string}|undefined;
    if (existing) {
      if (existing.base_commit!==result.commitSha) integrationFailure('baseline_conflict');
    } else {
      db.prepare(`INSERT INTO run_execution_baselines(project_id,run_id,feature_id,batch_id,repository_binding_id,binding_revision,repo_identity,base_commit,
        integration_id,plan_revision,authorization_digest,input_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(projectId,live.current.run.id,live.current.feature.id,live.current.batch.id,live.current.binding.id,live.current.binding.bindingRevision,
          live.current.binding.repoIdentity,result.commitSha,source.integrationId,source.revision,live.current.auth.authorizationDigest,source.inputDigest,now());
    }
    context.resources.releaseOwnerAfterStopInTransaction(projectId,{ownerId:live.row.owner_id,ownerVersion:live.row.owner_version});
    db.prepare(`UPDATE integration_execution_claims SET admission='settled',revision=revision+1,reason=NULL WHERE project_id=? AND operation_id=? AND admission<>'settled'`)
      .run(projectId,operationId);
  }
  async function execute(projectId:string,runId:string) {
    if(!accepting)return;
    options.assertCanDispatch();
    const current=context.snapshot(projectId,runId);
    const deliveryFacts = await verifyDeliveries(current);
    const frozen=context.snapshot(projectId,runId);
    if(integrationContextDigest(current)!==integrationContextDigest(frozen)) integrationFailure('authorization_changed');
    if(deliveryFacts.canReuseSingle) {
      const parent=frozen.predecessors[0]!;
      const proof={projectId,runId,authorizationDigest:frozen.auth.authorizationDigest,featureId:parent.feature.id,
        deliveryOperationId:parent.operation.intent.operationId,commitSha:parent.operation.actualCommit,
        treeSha:parent.operation.actualTree,evidenceDigest:parent.evidenceDigest};
      const content=Buffer.from(JSON.stringify(proof));
      const evidence=await options.publisher.publishArtifact({projectId,kind:'single-predecessor-baseline',mediaType:'application/json',
        locator:`integrations/reuse/${runId}/${randomUUID()}.json`,expectedHash:createHash('sha256').update(content).digest('hex'),content:[content]});
      atomic.transact('DagIntegration.reuseSingle',tx=>{
        const live=context.read(tx,projectId,runId);
        if(integrationContextDigest(live)!==integrationContextDigest(frozen))integrationFailure('authorization_changed');
        const source=tx.createIntegrationPlan({projectId,phaseId:live.batch.phaseId,batchId:live.batch.id,successorFeatureId:live.feature.id,
          targetBaseline:live.auth.targetBaseline,predecessors:[{projectId,phaseId:live.batch.phaseId,featureId:parent.feature.id,
            dependencyPassed:true,coveredInputIds:[parent.feature.id],ancestorVerified:true,delivery:{commitSha:parent.operation.actualCommit,
              evidenceId:parent.operation.intent.operationId,evidenceDigest:parent.evidenceDigest}}],
          approvedInputs:[{inputId:parent.feature.id,digest:integrationHash(proof)}],mergeOrder:[parent.feature.id],verificationScope:live.policy.selectedCheckKeys,
          strategySummary:{authorizationDigest:live.auth.authorizationDigest,checkPolicyDigest:live.approval.checkPolicyDigest},
          integrationResult:{commitSha:parent.operation.actualCommit,treeSha:parent.operation.actualTree,
            verificationEvidence:{evidenceId:evidence.artifact.id,evidenceDigest:evidence.artifact.contentHash},llmNoConflictText:null}});
        const plan=tx.freezeIntegrationPlan({projectId,integrationId:source.integrationId,expectedRevision:source.revision});
        if(plan.status!=='integration_passed')integrationFailure('integration_not_verified');
        db.prepare(`INSERT INTO run_execution_baselines(project_id,run_id,feature_id,batch_id,repository_binding_id,binding_revision,repo_identity,base_commit,
          integration_id,plan_revision,authorization_digest,input_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(projectId,runId,live.feature.id,
            live.batch.id,live.binding.id,live.binding.bindingRevision,live.binding.repoIdentity,parent.operation.actualCommit,plan.integrationId,plan.revision,
            live.auth.authorizationDigest,plan.inputDigest,now());
      });
      options.wake();return;
    }
    const admission=atomic.transact('DagIntegration.admit',tx=>{
      const live=context.read(tx,projectId,runId);
      if(integrationContextDigest(live)!==integrationContextDigest(frozen)) integrationFailure('authorization_changed');
      const previous=db.prepare('SELECT operation_id FROM integration_execution_claims WHERE project_id=? AND run_id=?').get(projectId,runId) as {operation_id:string}|undefined;
      if(previous)return { ...context.claim(projectId,previous.operation_id), fresh:false };
      const inputs=live.predecessors.map(parent=>({inputId:parent.feature.id,digest:integrationHash({planDigest:parent.feature.planDigest,commit:parent.operation.actualCommit,evidence:parent.evidenceDigest})}));
      const sourceInput={projectId,phaseId:live.batch.phaseId,batchId:live.batch.id,successorFeatureId:live.feature.id,targetBaseline:live.auth.targetBaseline,
        predecessors:live.predecessors.map(parent=>({projectId,phaseId:live.batch.phaseId,featureId:parent.feature.id,dependencyPassed:true,
          coveredInputIds:[parent.feature.id],ancestorVerified:true,delivery:{commitSha:parent.operation.actualCommit!,evidenceId:parent.operation.intent.operationId,evidenceDigest:parent.evidenceDigest}})),
        approvedInputs:inputs,mergeOrder:live.predecessors.map(parent=>parent.feature.id),verificationScope:live.policy.selectedCheckKeys,
        strategySummary:{authorizationDigest:live.auth.authorizationDigest,checkPolicyDigest:live.approval.checkPolicyDigest,deliveryPolicyDigest:live.deliveryPolicyDigest},integrationResult:null};
      const calculated=createIntegrationPlan(sourceInput);
      let source=tx.createIntegrationPlan(sourceInput);
      if(source.integrationId!==calculated.integrationId)integrationFailure('integration_identity_changed');
      source=tx.freezeIntegrationPlan({projectId,integrationId:source.integrationId,expectedRevision:source.revision});
      const plan=createIntegrationExecutionPlan({projectId,phaseId:live.batch.phaseId,batchId:live.batch.id,runId,successorFeatureId:live.feature.id,
        target:{baseCommit:live.auth.targetBaseline,repoIdentity:live.binding.repoIdentity,canonicalPath:live.binding.canonicalPath,gitCommonDir:live.binding.gitCommonDir!},
        predecessors:live.predecessors.map(parent=>({projectId,phaseId:live.batch.phaseId,batchId:live.batch.id,runId,featureId:parent.feature.id,
          dependencyPassed:true,coveredInputIds:[parent.feature.id],delivery:{commitSha:parent.operation.actualCommit!,repoIdentity:live.binding.repoIdentity,
            inputDigest:computeCoveredInputDigest(inputs.filter(input=>input.inputId===parent.feature.id)),evidenceId:parent.operation.intent.operationId,evidenceDigest:parent.evidenceDigest}})),
        approvedInputs:inputs,mergeOrder:source.mergeOrder,verificationScope:source.verificationScope,integrationResult:null});
      const ownerId=`integration-${hostOwner}`, ownerVersion=1;
      const intent={projectId,operationId:plan.integrationId,featureId:live.feature.id,runId,attemptId:null,executionVersion:1,operationType:'integration' as const,
        repositoryBindingId:live.binding.id,repoIdentity:live.binding.repoIdentity,worktreePath:join(options.dataRoot,'projects',projectId,'integrations',plan.integrationId),
        expectedHead:plan.target.baseCommit,candidateTree:plan.target.baseCommit,codeDigest:plan.inputDigest,verificationRefs:[],approvalRefs:[],message:'deterministic integration',
        gitIdentity:live.delivery.gitIdentity,deliveryPolicyDigest:live.deliveryPolicyDigest,runtimeSource:null,ownerId,hostInstanceId:hostOwner,integrationPlan:plan,
        budgetSnapshot:{ownerVersion,sourcePlanId:source.integrationId,sourcePlanRevision:source.revision,checkPolicyDigest:live.approval.checkPolicyDigest,
          authorizationDigest:live.auth.authorizationDigest,
          predecessorRuns:Object.fromEntries(live.predecessors.map(parent=>[parent.feature.id,{batchId:parent.run.batchId,runId:parent.run.id}])),
          predecessorRevisions:Object.fromEntries(live.predecessors.map(parent=>[parent.feature.id,parent.feature.revision]))},
        expectedFeatureRevision:live.feature.revision};
      const resourceSet=normalizeFeatureResourceSet({projectId,resources:[...live.resourceSet.resources.map(({accessMode:_a,leaseMode:_l,...resource})=>resource),
        {kind:'worktree_write_exclusive',key:`worktree:${plan.integrationId}`} ]});
      const leaseUntilUtcMs = live.deadlineUtcMs === Infinity ? now() + 3_600_000 : live.deadlineUtcMs;
      context.resources.acquireInTransaction({resourceSet,owner:{ownerId,ownerVersion},leaseUntilUtcMs});
      db.prepare(`INSERT INTO integration_execution_claims(project_id,operation_id,run_id,source_plan_id,owner_id,owner_version,intent,admission,created_at)
        VALUES(?,?,?,?,?,?,?,'owned',?)`).run(projectId,plan.integrationId,runId,source.integrationId,ownerId,ownerVersion,JSON.stringify(intent),now());
      return {...context.claim(projectId,plan.integrationId),fresh:true};
    });
    const operationId=admission.intent.operationId;
    const processes=processPort(projectId,operationId);
    const confirm=async(identity:CommandProcessIdentity)=>({launchId:identity.launchId});
    const driverFor=()=>gitAdapters.createGitCommitDriver({processes,confirmProcessIdentity:confirm});
    const workspace=gitAdapters.createIntegrationGitWorkspace({commandProcess:processes,confirmProcessIdentity:confirm,metadataLock:options.lock,targetMode:'frozen_commit'});
    const authorize=(tx:CommandTransaction)=>context.authorize(tx,projectId,operationId);
    let observation:IntegrationExecutionObservation|null=null;
    if(admission.fresh) {
      await mkdir(dirname(admission.intent.worktreePath),{recursive:true,mode:0o700});
      const service=createDeterministicIntegrationService({atomic,journal,workspace,nowUtcMs:now,
        readAuthorization:tx=>{const auth=authorize(tx);return {intent:auth.intent,approvalCurrent:true,budgetAllowed:true,
          ownerVersion:auth.row.owner_version,resourceSet:auth.resourceSet,leases:auth.leases,writerIdentity:{operationId}};},
        verifyWriterStopped:()=>stopped(projectId,operationId)});
      observation=await service.start({projectId,operationId,commandId:randomUUID(),expectedFeatureRevision:admission.intent.expectedFeatureRevision,inputDigest:admission.intent.integrationPlan!.inputDigest});
    } else {
      if(admission.row.admission==='settled') return;
      if(!await stopped(projectId,operationId)){quarantine(projectId,operationId,'stop_unconfirmed');return;}
      atomic.transact('DagIntegration.recoverResources', tx => {
        if (tx.getGitOperation(projectId, operationId).status === 'pending') context.reauthorizeStopped(tx, projectId, operationId);
      });
      const recovery=createGitIntegrationReconciliationService({atomic,journal,reader:createIntegrationGitRecoveryReader({driverFor,targetMode:'frozen_commit'}),nowUtcMs:now,
        readAuthorization:(_request,tx)=>{options.assertCanDispatch();const auth=tx?context.authorize(tx,projectId,operationId):readAuth(projectId,operationId);return {intent:auth.intent,approvalCurrent:true,ownerVersion:auth.row.owner_version,resourceSet:auth.resourceSet,leases:auth.leases};},
        verifyWriterStopped:()=>stopped(projectId,operationId)});
      const result=await recovery.reconcile({projectId,operationId}); observation=result.observation;
      if (result.outcome === 'blocked' && result.reasonCode === 'merge_conflict'
        && observation?.outcome === 'blocked' && observation.workspace?.facts.unresolvedPaths.length) {
        atomic.transact('DagIntegration.recoveryConflict', tx => {
          authorize(tx); journal.append(tx, projectId, operationId,
            tx.getGitOperation(projectId, operationId).revision, observation!, true);
        });
      }
      if (result.outcome === 'blocked' && result.reasonCode === 'workspace_dirty'
        && observation?.workspace && workspace.recoverMerge) {
        const auth = readAuth(projectId, operationId);
        const recovered = await workspace.recoverMerge({ plan: admission.intent.integrationPlan!,
          integrationPath: admission.intent.worktreePath, owner: { ownerId: auth.row.owner_id, ownerVersion: auth.row.owner_version },
          gitIdentity: admission.intent.gitIdentity, beforeWrite: () => { readAuth(projectId, operationId); },
          onStep: next => atomic.transact('DagIntegration.recoveryMergeStep', tx => {
            authorize(tx); journal.append(tx, projectId, operationId, tx.getGitOperation(projectId, operationId).revision,
              { outcome: 'merging', reason: null, workspace: next, steps: next.steps });
          }) }, observation.workspace);
        observation = { outcome: recovered.status === 'succeeded' ? 'pending_verification'
          : recovered.status === 'unknown' ? 'unknown' : 'blocked', reason: recovered.reason,
          workspace: recovered.workspace, steps: recovered.steps };
        atomic.transact('DagIntegration.recoveredMerge', tx => {
          authorize(tx); journal.append(tx, projectId, operationId, tx.getGitOperation(projectId, operationId).revision, observation!);
        });
        if (recovered.status !== 'succeeded') integrationFailure(recovered.reason ?? 'workspace_dirty');
      }
      if (result.outcome === 'pending' && result.reasonCode === 'workspace_missing'
        && observation?.outcome === 'blocked' && observation.reason === 'source_dirty'
        && observation.workspace === null && observation.steps.length === 0) {
        // No Git writer/worktree was admitted. Reuse the frozen operation only;
        // prepare still checks absence, frozen objects, identity and locks.
        const service=createDeterministicIntegrationService({atomic,journal,workspace,nowUtcMs:now,
          readAuthorization:tx=>{const auth=authorize(tx);return {intent:auth.intent,approvalCurrent:true,budgetAllowed:true,
            ownerVersion:auth.row.owner_version,resourceSet:auth.resourceSet,leases:auth.leases,writerIdentity:{operationId}};},
          verifyWriterStopped:()=>stopped(projectId,operationId)});
        observation=await service.start({projectId,operationId,commandId:randomUUID(),
          expectedFeatureRevision:admission.intent.expectedFeatureRevision,inputDigest:admission.intent.integrationPlan!.inputDigest},
          {retryUncreatedPreparation:true});
      }
      if ((result.outcome === 'blocked' && observation?.outcome !== 'pending_verification') || result.outcome === 'unknown' || !observation) {
        integrationFailure(result.reasonCode ?? 'integration_pending');
      }
      if(observation?.outcome==='merging' && observation.workspace) {
        const auth=readAuth(projectId,operationId), original=observation.workspace;
        const resumed=await workspace.resume!({plan:admission.intent.integrationPlan!,integrationPath:admission.intent.worktreePath,
          owner:{ownerId:auth.row.owner_id,ownerVersion:auth.row.owner_version},gitIdentity:admission.intent.gitIdentity,
          beforeWrite:()=>{readAuth(projectId,operationId);},onStep:next=>atomic.transact('DagIntegration.recoveryStep',tx=>{
            authorize(tx);journal.append(tx,projectId,operationId,tx.getGitOperation(projectId,operationId).revision,{outcome:'merging',reason:null,workspace:next,steps:next.steps});})},original);
        if(resumed.status==='ready') {
          const merged=await workspace.merge(original);
          observation={outcome:merged.status==='succeeded'?'pending_verification':merged.status==='unknown'?'unknown':'blocked',reason:merged.reason,workspace:merged.workspace,steps:merged.steps};
          atomic.transact('DagIntegration.recoveryMerge',tx=>{authorize(tx);journal.append(tx,projectId,operationId,tx.getGitOperation(projectId,operationId).revision,observation!);});
        }
      }
    }
    if(observation?.outcome!=='pending_verification'||!observation.workspace) {
      integrationFailure(observation?.reason ?? 'integration_pending');
    }
    if(!await stopped(projectId,operationId)){quarantine(projectId,operationId,'stop_unconfirmed');return;}
    const verifier=createNodeIntegrationVerificationExecutor({processes,artifacts:options.artifacts,files:options.files,publisher:options.publisher,
      driverFor,inspector:gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],processes,confirmProcessIdentity:confirm,integrationRepair:true}),
      authorize:async input=>{
        await prepareCheckEnvironment(projectId, operationId);
        const auth=readAuth(projectId,operationId);
        if(input.sourcePlanId!==auth.row.source_plan_id||input.inputDigest!==atomic.transact('DagIntegration.source',tx=>tx.getIntegrationPlan(projectId,auth.row.source_plan_id)).inputDigest)integrationFailure('input_digest_mismatch');
        return {deadlineUtcMs:auth.current.deadlineUtcMs,bindingId:auth.current.binding.id,bindingRevision:auth.current.binding.bindingRevision};
      },confirmProcessIdentity:async(_input,identity)=>confirm(identity),assertOutsideTransaction:outside,nowUtcMs:now,
      resolveCwd:async(root,ref)=>{if(ref===null)return root;const result=await createBaselineWorkspaceReader().resolveContainedCwd(root,ref);if(result.status!=='inside')integrationFailure('verification_cwd_invalid');return result.canonicalPath;},
      resolveEnvironment:ref=>{if(ref!==null)integrationFailure('verification_environment_unavailable');return{};}});
    const executor={async start(input:IntegrationVerificationExecutionInput){
      const cached=atomic.transact('DagIntegration.verificationAdmit',tx=>{
        const auth=authorize(tx);
        if(auth.row.verification_result)return JSON.parse(auth.row.verification_result);
        if(auth.row.verification_started && auth.row.reason !== 'verification_retry_authorized')integrationFailure(auth.row.reason ?? 'verification_reconciliation_required');
        db.prepare('UPDATE integration_execution_claims SET verification_started=1,reason=NULL,revision=revision+1 WHERE project_id=? AND operation_id=?').run(projectId,operationId);return null;
      });
      if(cached)return cached;
      let result;
      try { result=await verifier.start(input); }
      catch (error) {
        const detail = error && typeof error === 'object' ? error as {reason?:unknown;details?:{reason?:unknown}} : {};
        const reason = detail.details?.reason ?? detail.reason;
        const safe = typeof reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : 'verification_executor_failed';
        session.transactWrite('DagIntegration.verificationError', () => db.prepare('UPDATE integration_execution_claims SET reason=? WHERE project_id=? AND operation_id=?')
          .run(safe, projectId, operationId));
        throw error;
      }
      atomic.transact('DagIntegration.verificationReceipt',tx=>{authorize(tx);db.prepare('UPDATE integration_execution_claims SET verification_result=?,revision=revision+1 WHERE project_id=? AND operation_id=?')
        .run(JSON.stringify(result),projectId,operationId);});return result;
    }};
    const rawAuth=readAuth(projectId,operationId);
    const observed=atomic.transact('DagIntegration.operation',tx=>tx.getGitOperation(projectId,operationId));
    if(observed.status==='succeeded') {
      // A prior settlement may have committed before the baseline binding receipt.
      // Bind only the same verified plan/operation below; never rerun checks or Git.
      const source=atomic.transact('DagIntegration.settledPlan',tx=>tx.getIntegrationPlan(projectId,admission.row.source_plan_id));
      if(source.status!=='integration_passed')integrationFailure('integration_not_verified');
    }
    const auth=rawAuth;
    const verified=await createIntegrationVerificationService({atomic,journal,executor,nowUtcMs:now,readAuthorization:(tx)=>{authorize(tx);return true;}}).run({projectId,operationId,
      ownerId:auth.row.owner_id,ownerVersion:auth.row.owner_version,verificationPlan:auth.current.policy,targets:auth.current.policy.selectedCheckKeys});
    if(verified.outcome!=='passed'||!verified.integration) integrationFailure(context.claim(projectId,operationId).row.reason ?? verified.reason ?? 'integration_pending');
    if(!await stopped(projectId,operationId)){quarantine(projectId,operationId,'stop_unconfirmed');return;}
    atomic.transact('DagIntegration.bindSuccessor',tx=>settleIntegrationSuccessInTransaction(tx,projectId,operationId,runId));
    options.wake();
  }
  async function ensure(projectId:string,runId:string) {
    const run=atomic.transact('DagIntegration.run',tx=>tx.getExecutionRun(projectId,runId));
    debugEvent('integration.baseline', { projectId, runId, expected: run.inputSnapshot.integrationAuthorization,
      actual: readRunExecutionBaseline(db,run), gate: 'baseline-ready' });
    if(run.inputSnapshot.integrationAuthorization===undefined||readRunExecutionBaseline(db,run))return;
    const key=`${projectId}:${runId}`;
    const prior=pending.get(key);if(prior)return prior;
    const predecessor = projectTails.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    const queued = predecessor.then(() => turn);
    projectTails.set(projectId, queued);
    const work=predecessor.then(() => debugSpan('integration.execute', () => execute(projectId,runId), { projectId, runId }));
    pending.set(key,work);
    try{await work;}catch(error){
      debugEvent('integration.failure', { projectId, runId }, 'error', error);
      const reason=error && typeof error==='object' && 'details' in error ? (error as {details?:{reason?:unknown}}).details?.reason : undefined;
      const recorded=typeof reason==='string' && /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : 'integration_pending';
      if (recorded === 'integration_pending' && error instanceof Error) {
        // Persist code locations only: exception messages can contain command output or secrets.
        const locations = (error.stack ?? '').split('\n').slice(1, 9).flatMap(line => {
          const match = /[/\\]([^/\\]+\.[cm]?[jt]s):(\d+):(\d+)\)?$/.exec(line.trim());
          return match ? [`${match[1]}:${match[2]}:${match[3]}`] : [];
        });
        const content = Buffer.from(JSON.stringify({ runId, reason: recorded,
          errorType: /^[A-Za-z]+Error$/.test(error.name) ? error.name : 'Error', locations }));
        const digest = createHash('sha256').update(content).digest('hex');
        if (diagnosticDigests.get(key) !== digest) {
          await options.publisher.publishArtifact({ projectId, kind: 'integration-diagnostic', mediaType: 'application/json',
            locator: `integrations/diagnostics/${runId}/${randomUUID()}.json`, expectedHash: digest, content: [content] });
          diagnosticDigests.set(key, digest);
        }
      }
      session.transactWrite('DagIntegration.reason',()=>db.prepare(`UPDATE runs SET reason=?,revision=revision+1,updated_at=? WHERE project_id=? AND id=? AND status='queued' AND reason IS NOT ?`)
        .run(recorded,now(),projectId,runId,recorded));throw error;
    }finally{
      release();
      if(pending.get(key)===work)pending.delete(key);
      void queued.finally(() => { if(projectTails.get(projectId)===queued) projectTails.delete(projectId); });
    }
    const fresh=atomic.transact('DagIntegration.run',tx=>tx.getExecutionRun(projectId,runId));
    if(!readRunExecutionBaseline(db,fresh))integrationFailure('integration_pending');
  }
  async function verificationSummary(projectId: string, ref: {id: string; digest: string}) {
    const record = await options.artifacts.getArtifactInputRef(projectId, ref.id);
    if (record.contentHash !== ref.digest || record.sizeBytes > 1_000_000) integrationFailure('verification_evidence_incomplete');
    const source = await options.files.openFinalRead({projectId, artifactId: ref.id});
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of source.stream) {
      const bytes = Buffer.from(chunk); size += bytes.length;
      if (size > 1_000_000) integrationFailure('verification_evidence_incomplete');
      chunks.push(bytes);
    }
    const body = Buffer.concat(chunks);
    if (createHash('sha256').update(body).digest('hex') !== ref.digest) integrationFailure('verification_evidence_incomplete');
    const report = JSON.parse(body.toString('utf8')) as {results?: {checkKey:string;status:string;reason:string|null;exitCode:number|null;testCount:number|null;outputRef:unknown;reportRef:unknown}[]};
    const results = report.results ?? [];
    const failures = results.filter(result => result.status !== 'passed');
    return { checks: failures.slice(0, 8).map(({checkKey,status,reason,exitCode,testCount,outputRef,reportRef}) =>
      ({checkKey,status,reason,exitCode,testCount,outputRef,reportRef})),
      checkSummary: { total: results.length, failed: failures.length, truncated: failures.length > 8 },
      verificationResultRef: ref };
  }
  return {ensure,
    async resolveConflicts(input: import('../ports/commands.js').ValidatedIntegrationStartPayload & { projectId: string; expectedRevision: number; commandId: string }) {
      if (!accepting || !input.resolution) integrationFailure('integration_quiescing');
      const key = `${input.projectId}:${input.runId}`;
      while (pending.has(key)) {
        try { await pending.get(key); } catch { /* Recheck durable conflict facts below after the scanner settles. */ }
      }
      if (input.resolution.gitAgent) return authorizeConflictRepair(input);
      let commit: string | undefined;
      let verificationAuthorized = false;
      let failedChecks: Awaited<ReturnType<typeof verificationSummary>> | undefined;
      const work = (async () => {
        const { projectId, operationId, resolution } = input;
        const replay = reverifications.read(projectId, input.commandId);
        if (replay) {
          const frozen = context.claim(projectId, operationId).intent;
          const originalHead = resolution!.candidateCommit === undefined ? replay.head
            : atomic.transact('DagIntegration.reverificationOriginal', tx => journal.read(tx, projectId, operationId)?.workspace?.currentHead);
          if (replay.operationId !== operationId || replay.runId !== input.runId || originalHead !== resolution!.expectedHead
            || replay.head !== (resolution!.candidateCommit ?? resolution!.expectedHead)
            || !frozen.integrationPlan || (input.inputDigest !== undefined && frozen.integrationPlan.inputDigest !== input.inputDigest)
            || !resolution!.retryVerification || resolution!.files.length
            || frozen.featureId !== input.featureId || frozen.expectedFeatureRevision !== input.expectedRevision
            || frozen.integrationPlan?.batchId !== input.batchId) {
            integrationFailure('reverification_identity_changed');
          }
          if (replay.result) {
            if (replay.result.status !== 'passed') {
              if (!await stopped(projectId, operationId)) integrationFailure('stop_unconfirmed');
              atomic.transact('DagIntegration.reconcileReverificationReceipt', tx => {
                const auth = context.authorize(tx, projectId, operationId);
                const op = tx.getGitOperation(projectId, operationId);
                const plan = tx.getIntegrationPlan(projectId, auth.row.source_plan_id);
                if (op.status !== 'failed' || op.reasonCode !== 'verification_failed'
                  || op.actualCommit !== replay.result!.commitSha || op.actualTree !== replay.result!.treeSha
                  || plan.inputDigest !== replay.result!.inputDigest || replay.result!.stopped !== true) integrationFailure('reverification_identity_changed');
                if (auth.row.verification_result === null) db.prepare('UPDATE integration_execution_claims SET verification_result=?,revision=revision+1 WHERE project_id=? AND operation_id=?')
                  .run(JSON.stringify(replay.result), projectId, operationId);
              });
              failedChecks = await verificationSummary(projectId, replay.result.verificationResult);
              return;
            }
            commit = replay.head;
            return;
          }
          // Explicit command replay may resume an unsettled verification only
          // after the authorization, clean HEAD and process-stop checks below.
        }
        if (resolution!.retryVerification) {
          if (!await stopped(projectId, operationId)) integrationFailure('stop_unconfirmed');
          atomic.transact('DagIntegration.reauthorizeStoppedVerification', tx => {
            const claim = context.claim(projectId, operationId);
            if (claim.row.verification_result === null && tx.getGitOperation(projectId, operationId).status === 'pending') {
              context.reauthorizeStopped(tx, projectId, operationId);
              db.prepare("UPDATE integration_execution_claims SET reason='verification_retry_authorized',revision=revision+1 WHERE project_id=? AND operation_id=? AND verification_result IS NULL")
                .run(projectId, operationId);
            }
          });
          atomic.transact('DagIntegration.recoverReverificationEvidence', tx => {
            const auth = context.authorize(tx, projectId, operationId);
            const op = tx.getGitOperation(projectId, operationId);
            if (auth.row.verification_result !== null || op.status !== 'failed' || op.reasonCode !== 'verification_failed') return;
            const saved = db.prepare('SELECT attempt_id FROM integration_reverification_attempts WHERE project_id=? AND operation_id=? AND result IS NOT NULL ORDER BY started_at DESC,attempt_id DESC LIMIT 1')
              .get(projectId, operationId) as { attempt_id: string } | undefined;
            const attempt = saved && reverifications.read(projectId, saved.attempt_id);
            const source = tx.getIntegrationPlan(projectId, auth.row.source_plan_id);
            if (!attempt?.result || attempt.result.stopped !== true || attempt.result.status === 'passed'
              || attempt.runId !== input.runId || attempt.ownerId !== auth.row.owner_id || attempt.ownerVersion !== auth.row.owner_version
              || attempt.head !== op.actualCommit || attempt.tree !== op.actualTree || source.status !== 'blocked'
              || attempt.inputDigest !== source.inputDigest || attempt.policyDigest !== integrationHash(auth.current.policy)
              || attempt.sourcePlanRevision !== source.revision) integrationFailure('reverification_identity_changed');
            db.prepare('UPDATE integration_execution_claims SET verification_result=?,revision=revision+1 WHERE project_id=? AND operation_id=? AND verification_result IS NULL')
              .run(JSON.stringify(attempt.result), projectId, operationId);
          });
          const claim = context.claim(projectId, operationId);
          if (claim.row.verification_result) atomic.transact('DagIntegration.reauthorizeVerification', tx => {
            const auth = context.reauthorizeVerification(tx, projectId, operationId);
            if (auth.current.run.id !== input.runId || auth.current.batch.id !== input.batchId
              || auth.current.feature.id !== input.featureId || auth.current.feature.revision !== input.expectedRevision
              || !auth.intent.integrationPlan
              || (input.inputDigest !== undefined && auth.intent.integrationPlan.inputDigest !== input.inputDigest)) integrationFailure('resolution_identity_changed');
          });
        }
        const initial = readAuth(projectId, operationId);
        if (initial.current.run.id !== input.runId || initial.current.batch.id !== input.batchId
          || initial.current.feature.id !== input.featureId || initial.current.feature.revision !== input.expectedRevision
          || !initial.intent.integrationPlan
          || (input.inputDigest !== undefined && initial.intent.integrationPlan.inputDigest !== input.inputDigest)
          || (input.inputDigest === undefined && !resolution!.retryVerification)) integrationFailure('resolution_identity_changed');
        if (!await stopped(projectId, operationId)) integrationFailure('stop_unconfirmed');
        const observed = atomic.transact('DagIntegration.resolutionEvidence', tx => journal.read(tx, projectId, operationId));
        const workspace = observed?.workspace;
        if (resolution!.retryVerification) {
          if (!workspace || observed?.outcome !== 'pending_verification' || workspace.currentHead !== resolution!.expectedHead
            || workspace.facts.unresolvedPaths.length || resolution!.files.length) integrationFailure('verification_retry_not_safe');
          const inspector = gitAdapters.createWorkspaceInspector({ authorizedRoots: [options.dataRoot], processes: processPort(projectId, operationId),
            integrationRepair: true, confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) });
          const baseline = { repositoryBindingId: initial.current.binding.id, repositoryBindingRevision: initial.current.binding.bindingRevision,
            repoIdentity: initial.intent.repoIdentity, canonicalPath: workspace.path, gitCommonDir: workspace.gitCommonDir,
            branch: 'HEAD', baseCommit: workspace.targetBase };
          let verificationWorkspace = workspace;
          const inspected = await inspector.inspect(baseline);
          const candidateCommit = resolution!.candidateCommit;
          if (inspected.repository.headCommit !== (candidateCommit ?? resolution!.expectedHead) || inspected.statusPorcelainBase64 !== ''
            || !await stopped(projectId, operationId)) integrationFailure('verification_retry_not_safe');
          if (candidateCommit !== undefined) {
            if (!initial.row.verification_result || !inspected.complete) integrationFailure('verification_retry_not_safe');
            const git = gitAdapters.createGitCommitDriver({ processes: processPort(projectId, operationId),
              confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) })
              .open(baseline, () => { readAuth(projectId, operationId); });
            const facts = await git.facts();
            if (facts.head !== candidateCommit || !isDeepStrictEqual(facts.parents, [workspace.currentHead])
              || facts.tree === workspace.facts.tree || (await git.mergeHeads!()).length !== 0
              || !await stopped(projectId, operationId)) integrationFailure('verification_retry_not_safe');
            verificationWorkspace = { ...workspace, currentHead: facts.head, facts: { ...workspace.facts,
              head: facts.head, tree: facts.tree, parents: facts.parents } };
          }
          const preparationRetry = !initial.row.verification_result && initial.row.verification_started;
          debugEvent('integration.reverification.admit', { projectId, runId: input.runId, operationId,
            commandId: input.commandId, reason: initial.row.reason, actual: initial.row.verification_started,
            allowed: Boolean(preparationRetry), result: initial.row.verification_result !== null });
          if (initial.row.verification_result || preparationRetry) {
            const target = verificationWorkspace;
            const failed = initial.row.verification_result
              ? JSON.parse(initial.row.verification_result) as import('../ports/integration-verification.js').IntegrationVerificationExecutionResult : null;
            const candidate = atomic.transact('DagIntegration.reverificationCandidate', tx => {
              const auth = context.authorize(tx, projectId, operationId);
              const operation = tx.getGitOperation(projectId, operationId);
              const sourcePlan = tx.getIntegrationPlan(projectId, auth.row.source_plan_id);
              if ((preparationRetry ? operation.status !== 'pending'
                  : operation.status !== 'failed' || operation.reasonCode !== 'verification_failed')
                || (failed !== null && (failed.stopped !== true || failed.status === 'passed')) || sourcePlan.status !== 'blocked'
                || sourcePlan.integrationResult?.operationId !== operationId
                || sourcePlan.integrationResult.ownerId !== auth.row.owner_id
                || sourcePlan.integrationResult.ownerVersion !== auth.row.owner_version
                || (failed !== null && (failed.commitSha !== workspace.currentHead || failed.treeSha !== workspace.facts.tree))
                // The request identifies execution inputs; verification evidence
                // identifies the source plan, using a different digest domain.
                || (failed !== null && failed.inputDigest !== sourcePlan.inputDigest)
                || !isDeepStrictEqual([...sourcePlan.verificationScope].sort(), [...auth.current.policy.selectedCheckKeys].sort())) {
                integrationFailure('verification_retry_not_safe');
              }
              if (replay && (replay.tree !== target.facts.tree || replay.inputDigest !== sourcePlan.inputDigest
                || replay.policyDigest !== integrationHash(auth.current.policy) || replay.sourcePlanRevision !== sourcePlan.revision
                || replay.ownerId !== auth.row.owner_id || replay.ownerVersion !== auth.row.owner_version)) {
                integrationFailure('reverification_identity_changed');
              }
              reverifications.createInTransaction({ projectId, attemptId: input.commandId, operationId, runId: input.runId,
                head: target.currentHead, tree: target.facts.tree, inputDigest: sourcePlan.inputDigest,
                policyDigest: integrationHash(auth.current.policy), sourcePlanRevision: sourcePlan.revision,
                ownerId: auth.row.owner_id, ownerVersion: auth.row.owner_version, startedAt: replay?.startedAt ?? now() });
              return { operation, sourcePlan, sourcePlanId: sourcePlan.integrationId, observation: observed! };
            });
            const verifier = createNodeIntegrationVerificationExecutor({ processes: processPort(projectId, operationId),
              artifacts: options.artifacts, files: options.files, publisher: options.publisher,
              driverFor: () => gitAdapters.createGitCommitDriver({ processes: processPort(projectId, operationId),
                confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) }),
              inspector, assertOutsideTransaction: outside, nowUtcMs: now,
              authorize: async () => {
                await prepareCheckEnvironment(projectId, operationId);
                const auth = readAuth(projectId, operationId);
                if (integrationHash(auth.current.policy) !== integrationHash(initial.current.policy)) integrationFailure('authorization_changed');
                return { deadlineUtcMs: auth.current.deadlineUtcMs, bindingId: auth.current.binding.id,
                  bindingRevision: auth.current.binding.bindingRevision };
              },
              confirmProcessIdentity: async (_request, identity) => ({ launchId: identity.launchId }),
              resolveCwd: async (root, ref) => {
                if (ref === null) return root;
                const resolved = await createBaselineWorkspaceReader().resolveContainedCwd(root, ref);
                if (resolved.status !== 'inside') integrationFailure('verification_cwd_invalid');
                return resolved.canonicalPath;
              },
              resolveEnvironment: ref => { if (ref !== null) integrationFailure('verification_environment_unavailable'); return {}; },
            });
            const result = await verifier.start({ projectId, operationId, sourcePlanId: candidate.sourcePlanId,
              targetBaseline: candidate.sourcePlan.targetBaseline, inputDigest: candidate.sourcePlan.inputDigest,
              workspace: target, plan: initial.current.policy, targets: initial.current.policy.selectedCheckKeys });
            validateExecutionResult(result, candidate);
            if (result.commitSha !== target.currentHead || result.treeSha !== target.facts.tree
              || result.inputDigest !== candidate.sourcePlan.inputDigest || result.targetBase !== candidate.sourcePlan.targetBaseline
              || !await stopped(projectId, operationId)) integrationFailure('verification_retry_not_safe');
            atomic.transact('DagIntegration.settleReverification', tx => {
              const auth = context.authorize(tx, projectId, operationId);
              const source = tx.getIntegrationPlan(projectId, candidate.sourcePlanId);
              if (source.revision !== candidate.sourcePlan.revision || integrationHash(auth.current.policy) !== integrationHash(initial.current.policy)) {
                integrationFailure('authorization_changed');
              }
              reverifications.settleInTransaction(projectId, input.commandId, result);
              if (preparationRetry) {
                db.prepare('UPDATE integration_execution_claims SET verification_result=?,revision=revision+1 WHERE project_id=? AND operation_id=? AND verification_result IS NULL')
                  .run(JSON.stringify(result), projectId, operationId);
                tx.finalizeGitOperation({ projectId, operationId, expectedRevision: candidate.operation.revision,
                  status: result.status === 'passed' ? 'succeeded' : 'failed',
                  actualCommit: result.commitSha, actualTree: result.treeSha,
                  exitCode: result.status === 'passed' ? 0 : 1, durationMs: null,
                  reasonCode: result.status === 'passed' ? null : 'verification_failed',
                  deliveryStatus: 'not_requested', settledAtUtcMs: now(), recoveryState: 'preserved', workspacePreserved: true,
                  integrationResult: result.status === 'passed' ? {
                    commitSha: result.commitSha, treeSha: result.treeSha,
                    inputDigest: candidate.operation.intent.integrationPlan!.inputDigest,
                    integrationId: candidate.operation.intent.integrationPlan!.integrationId,
                    targetBaseline: candidate.sourcePlan.targetBaseline,
                    verificationEvidence: { evidenceId: result.verificationResult.id, evidenceDigest: result.verificationResult.digest,
                      planRef: result.verificationPlan, resultRef: result.verificationResult },
                  } : undefined });
              }
              if (result.status !== 'passed') return;
              tx.updateIntegrationPlanResult({ projectId, integrationId: source.integrationId, expectedRevision: source.revision,
                operationId, ownerId: auth.row.owner_id, ownerVersion: auth.row.owner_version,
                integrationResult: oldIntegrationResult(candidate, result) });
              settleIntegrationSuccessInTransaction(tx, projectId, operationId, input.runId);
            });
            if (result.status !== 'passed') {
              failedChecks = await verificationSummary(projectId, result.verificationResult);
              return;
            }
            commit = target.currentHead;
            return;
          }
          atomic.transact('DagIntegration.retryVerification', tx => {
            const auth = context.authorize(tx, projectId, operationId);
            if (auth.row.verification_result) integrationFailure('verification_retry_not_safe');
            db.prepare("UPDATE integration_execution_claims SET reason='verification_retry_authorized',revision=revision+1 WHERE project_id=? AND operation_id=?")
              .run(projectId, operationId);
          });
          commit = resolution!.expectedHead;
          verificationAuthorized = true;
          return;
        }
        if (!workspace || observed?.reason !== 'merge_conflict' || !workspace.facts.unresolvedPaths.length) integrationFailure('merge_conflict_evidence_required');
        const paths = resolution!.files.map(file => file.path).sort();
        if (!isDeepStrictEqual(paths, [...workspace.facts.unresolvedPaths].sort())
          || workspace.currentHead !== resolution!.expectedHead) integrationFailure('resolution_scope_changed');
        const plan = initial.intent.integrationPlan!;
        const next = plan.predecessors.find(parent => parent.featureId === plan.mergeOrder[observed.steps.length]);
        const inputSha = next?.delivery?.commitSha;
        if (!inputSha) integrationFailure('input_not_approved');
        const root = await realpath(workspace.path);
        const checkFiles = async () => {
          for (const file of resolution!.files) {
            const path = join(root, file.path), actual = await realpath(path), stat = await lstat(path);
            if (!actual.startsWith(root + sep) || actual !== path || !stat.isFile() || stat.isSymbolicLink() || stat.size > 4_000_000) integrationFailure('resolution_path_invalid');
            const content = await readFile(path);
            if (createHash('sha256').update(content).digest('hex') !== file.contentHash
              || /^(?:<{7}|={7}|>{7})(?:\s|$)/m.test(content.toString('utf8'))) integrationFailure('resolution_content_changed');
          }
        };
        const lease = await options.lock.acquire({ repoIdentity: initial.intent.repoIdentity, workspacePath: root,
          gitCommonDir: plan.target.gitCommonDir, operationId: randomUUID() });
        let stopConfirmed = true;
        try {
          const driver = gitAdapters.createGitCommitDriver({ processes: processPort(projectId, operationId),
            confirmProcessIdentity: async identity => ({ launchId: identity.launchId }),
            observeStop: receipt => { if (!receipt.stopConfirmed) stopConfirmed = false; } });
          const git = driver.open({ repositoryBindingId: initial.current.binding.id, repositoryBindingRevision: initial.current.binding.bindingRevision,
            repoIdentity: initial.intent.repoIdentity, canonicalPath: root, gitCommonDir: plan.target.gitCommonDir,
            branch: 'HEAD', baseCommit: plan.target.baseCommit }, () => { lease.assertCurrent?.(); readAuth(projectId, operationId); });
          const facts = await git.facts();
          if (facts.head !== resolution!.expectedHead) integrationFailure('resolution_head_changed');
          if (!isDeepStrictEqual(await git.mergeHeads!(), [inputSha])) integrationFailure('resolution_merge_changed');
          if ((await git.unstagedPaths()).some(path => !paths.includes(path))) integrationFailure('resolution_out_of_scope');
          const unresolved = await git.unmergedPaths!();
          if (unresolved.some(path => !paths.includes(path))) integrationFailure('resolution_scope_changed');
          await checkFiles();
          await git.stage(paths);
          if ((await git.unmergedPaths!()).length) integrationFailure('merge_conflict');
          await checkFiles();
          const tree = await git.tree();
          const result = await git.commit(`Merge ${inputSha} into ShipLoop integration ${plan.integrationId}\n`, initial.intent.gitIdentity);
          if (result.exitCode !== 0 || result.reason !== null) integrationFailure('merge_failed');
          const after = await git.facts();
          if (!isDeepStrictEqual(after.parents, [resolution!.expectedHead, inputSha]) || after.tree !== tree) integrationFailure('commit_facts_mismatch');
          commit = after.head;
        } finally {
          if (stopConfirmed && await stopped(projectId, operationId)) await lease.release();
        }
      })();
      pending.set(key, work);
      try { await work; }
      catch (error) {
        const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : undefined;
        if (typeof reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(reason)) integrationFailure(reason);
        throw error;
      } finally { if (pending.get(key) === work) pending.delete(key); }
      if (!failedChecks && input.resolution.files.length > 0
        && db.prepare('SELECT 1 FROM integration_repair_authorizations WHERE project_id=? AND run_id=?').get(input.projectId, input.runId)) {
        await ensure(input.projectId, input.runId);
        releaseResolvedRepairDispatch(input.projectId, input.runId);
      }
      options.wake();
      return { outcome: failedChecks ? 'verification_failed' : verificationAuthorized ? 'verification_authorized' : 'resolved', operationId: input.operationId, runId: input.runId,
        commit, runtimeCalled: false, ...(failedChecks ?? {}) };
    },
    async prepareRepairContext(projectId: string, repairId: string): Promise<IntegrationRepairContextReceipt> {
      if (!accepting) integrationFailure('integration_quiescing');
      const key = `repair-context:${projectId}:${repairId}`;
      const prior = pendingRepairContexts.get(key);
      if (prior) return prior;
      const work = repairContextService(projectId,repairId).prepare(projectId,repairId);
      pendingRepairContexts.set(key, work);
      void work.then(() => undefined, () => undefined).finally(() => {
        if (pendingRepairContexts.get(key) === work) pendingRepairContexts.delete(key);
      });
      return work;
    },
    async readRepairContext(projectId: string, repairId: string) {
      return repairContextService(projectId,repairId).read(projectId,repairId);
    },
    async consumeRepairRuntime(projectId: string, repairId: string, claim: IntegrationRepairAttemptClaim): Promise<IntegrationRepairConsumeResult> {
      if (!accepting) integrationFailure('integration_quiescing');
      if (claim.projectId !== projectId || claim.repairId !== repairId) integrationFailure('repair_identity_mismatch');
      const key = `repair-consumer:${projectId}:${repairId}`;
      const prior = pendingRepairConsumers.get(key);
      if (prior) return prior;
      const contexts = repairContextService(projectId,repairId);
      const attempts = createSqliteIntegrationRepairAttempts(session,{nowUtcMs:now});
      const baseline = await contexts.read(projectId,repairId);
      const sourceOperationId = atomic.transact('DagIntegration.repairSource',tx=>repairAuthorizations.read(tx,projectId,repairId).receipt.operationId);
      const inspector = gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],processes:options.processes,
        integrationRepair:true,confirmProcessIdentity:async identity=>({launchId:identity.launchId})});
      const authority = createIntegrationRepairRuntimeAuthority({atomic,claim,contexts,attempts,publisher:options.publisher,inspector});
      if (!options.runtimeFactory) integrationFailure('git_agent_driver_unavailable');
      options.assertCanDispatch();
      const runtime = options.runtimeFactory(authority);
      const transaction = <T>(callback:(tx:CommandTransaction)=>T) => atomic.transact('DagIntegration.repairAttempt',callback);
      const work = (async():Promise<IntegrationRepairConsumeResult> => {
        const result = await createIntegrationRepairConsumer({
          runtime,
          assertCurrent:async()=>{await contexts.assertCurrent(projectId,repairId);},
          store:{
            claim:()=>transaction(tx=>{contexts.assertCurrentInTransaction(tx,projectId,repairId);return attempts.claim(tx,claim);}),
            read:()=>transaction(tx=>attempts.read(tx,claim)),
            bind:request=>transaction(tx=>attempts.bind(tx,claim,request)),
            settle:(output,stopped)=>transaction(tx=>attempts.settle(tx,claim,output,stopped)),
          },
          onCandidate:async(output,attempt)=>{
            const prior = createSqliteIntegrationRepairCandidates(session, { claim, nowUtcMs: now }).read(projectId, repairId);
            if (prior.blockedReason !== null) integrationFailure(prior.blockedReason);
            if (attempt.operationId !== sourceOperationId || output.status === 'failed') integrationFailure('candidate_identity_mismatch');
            const current = await contexts.read(projectId,repairId);
            if (current.baseline.canonicalPath !== baseline.baseline.canonicalPath) integrationFailure('repair_workspace_changed');
            const source = atomic.transact('DagIntegration.repairVerificationSource',tx=>tx.getGitOperation(projectId,sourceOperationId));
            const plan = source.intent.integrationPlan;
            if (!plan) integrationFailure('integration_plan_missing');
            const verificationInspector = gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],processes:options.processes,
              integrationRepair:true,confirmProcessIdentity:async identity=>({launchId:identity.launchId})});
            const candidateBefore = await verificationInspector.inspect(current.baseline);
            if (!candidateBefore.complete || candidateBefore.conflictMarkerPaths === undefined || candidateBefore.conflictMarkerPaths.length !== 0) {
              integrationFailure('candidate_not_ready');
            }
            const observation = atomic.transact('DagIntegration.repairMergeProgress',tx=>journal.read(tx,projectId,sourceOperationId));
            // Later parents are not present yet. Use the same fenced merge-step
            // acceptance as explicit resolution; ensure still verifies the full DAG.
            if (observation?.reason === 'merge_conflict' && observation.steps.length + 1 < plan.mergeOrder.length) {
              const auth = readAuth(projectId,sourceOperationId);
              const files = attempt.request.conflictFiles.map(path=>{
                const entry = candidateBefore.contents.tracked.find(entry=>entry.path===path);
                if (!entry || entry.state !== 'present' || !entry.digest) integrationFailure('candidate_not_ready');
                return {path,contentHash:entry.digest};
              });
              await this.resolveConflicts({projectId,featureId:attempt.request.featureId,runId:attempt.runId,
                batchId:attempt.request.parentBatchId,operationId:sourceOperationId,inputDigest:plan.inputDigest,
                expectedRevision:auth.current.feature.revision,commandId:integrationHash({repairId,attemptId:attempt.attemptId,step:observation.steps.length}),
                resolution:{expectedHead:current.before.repository.headCommit,files}});
              return;
            }
            const git = gitAdapters.createGitCommitDriver({processes:options.processes,confirmProcessIdentity:async identity=>({launchId:identity.launchId})});
            const facts = await git.open(current.baseline,()=>outside()).facts();
            const verificationInput: IntegrationVerificationExecutionInput = {
              projectId,operationId:sourceOperationId,sourcePlanId:String(source.intent.budgetSnapshot?.sourcePlanId ?? plan.integrationId),
              targetBaseline:plan.target.baseCommit,inputDigest:plan.inputDigest,targets:current.verificationPlan.selectedCheckKeys,
              workspace:{workspaceId:plan.integrationId,ownerId:attempt.ownerId,ownerVersion:1,path:current.baseline.canonicalPath,
                gitCommonDir:current.baseline.gitCommonDir,repoIdentity:current.baseline.repoIdentity,targetBase:plan.target.baseCommit,
                plan,gitIdentity:source.intent.gitIdentity,status:'blocked',currentHead:facts.head,steps:[],
                facts:{...facts,statusPorcelain:Buffer.from(candidateBefore.statusPorcelainBase64,'base64').toString(),
                  unresolvedPaths:candidateBefore.conflictMarkerPaths}},
              plan:current.verificationPlan,
            };
            const verifier = createNodeIntegrationCandidateVerificationExecutor({processes:options.processes,
              artifacts:options.artifacts,files:options.files,publisher:options.publisher,driverFor:()=>git,
              inspector:verificationInspector,authorize:async()=>{
                await prepareCheckEnvironment(projectId, sourceOperationId);
                return {deadlineUtcMs:attempt.deadlineUtcMs,bindingId:current.baseline.repositoryBindingId,
                  bindingRevision:current.baseline.repositoryBindingRevision};},confirmProcessIdentity:async(_input,identity)=>({launchId:identity.launchId}),
              resolveCwd:async(root,ref)=>{if(ref===null)return root;const resolved=await createBaselineWorkspaceReader().resolveContainedCwd(root,ref);
                if(resolved.status!=='inside')integrationFailure('verification_cwd_invalid');return resolved.canonicalPath;},
              resolveEnvironment:ref=>{if(ref!==null)integrationFailure('verification_environment_unavailable');return{};},assertOutsideTransaction:outside,nowUtcMs:now},
              {operationId:sourceOperationId,inputDigest:plan.inputDigest,inspection:candidateBefore});
            const result = await verifier.start(verificationInput);
            const body = Buffer.from(stableStringify({schemaVersion:1,projectId,repairId,attemptId:attempt.attemptId,
              operationId:sourceOperationId,inputDigest:plan.inputDigest,status:result.status,stopped:result.stopped,
              verificationPlan:result.verificationPlan,verificationResult:result.verificationResult}));
            const published = await options.publisher.publishArtifact({projectId,kind:'integration-repair-verification-binding',mediaType:'application/json',
              locator:`integrations/repairs/${repairId}/${attempt.attemptId}/verification-binding.json`,
              expectedHash:createHash('sha256').update(body).digest('hex'),content:[body]});
            if (result.status !== 'passed' || !result.stopped) {
              createSqliteIntegrationRepairCandidates(session,{claim,nowUtcMs:now}).hold(projectId,repairId,'invalid_runtime_output');
              integrationFailure('verification_failed');
            }
            const artifact = await options.artifacts.getArtifactInputRef(projectId,published.artifact.id);
            const verifications = createSqliteIntegrationRepairVerifications(session,{nowUtcMs:now});
            atomic.transact('DagIntegration.bindRepairVerification',tx=>{
              const currentAttempt = attempts.read(tx,claim);
              if (currentAttempt.stoppedAtUtcMs === null || currentAttempt.output === null) integrationFailure('verification_attempt_not_stopped');
              verifications.bind(tx,{projectId,repairId,attemptId:attempt.attemptId,artifact,
                planRef:result.verificationPlan,resultRef:result.verificationResult,inputDigest:plan.inputDigest});
            });
            const repairCandidates = createSqliteIntegrationRepairCandidates(session,{claim,nowUtcMs:now});
            const verificationStoreForFinalization = createSqliteIntegrationRepairVerifications(session,{nowUtcMs:now});
            const operationsForFinalization = createSqliteGitOperationStore(session,{nowUtcMs:now});
            const finalizationRepair = repairCandidates.read(projectId,repairId);
            const finalizationSource = atomic.transact('DagIntegration.repairFinalizationSource',tx=>tx.getGitOperation(projectId,sourceOperationId));
            const finalizationPlan = gitAgentIntegrationCommitPlan(finalizationRepair,finalizationSource.intent.integrationPlan!);
            const finalizationInspector = gitAdapters.createWorkspaceInspector({authorizedRoots:[options.dataRoot],processes:options.processes,
              integrationRepair:true,confirmProcessIdentity:async identity=>({launchId:identity.launchId})});
            const finalizationDriver = gitAdapters.createGitCommitDriver({processes:options.processes,confirmProcessIdentity:async identity=>({launchId:identity.launchId})});
            const finalizationResources = {
              read: () => { throw new Error('repair integration must use IntegrationCommitResourceFence'); },
            };
            const integrationResources = {
              read(request: {projectId:string;operationId:string}, identity: {projectId:string;attemptId:string;owner:string;hostInstanceId:string;executionVersion:number},tx?:CommandTransaction) {
                if (request.projectId!==projectId || request.operationId!==finalizationPlan.integrationId
                  || identity.owner!==finalizationRepair.attempts.at(-1)?.ownerId) integrationFailure('workspace_not_held');
                const auth = tx === undefined ? atomic.transact('DagIntegration.repairResourceRead',tx=>context.authorize(tx,projectId,sourceOperationId))
                  : context.authorize(tx,projectId,sourceOperationId);
                return {integrationId:finalizationSource.intent.integrationPlan!.integrationId,ownerVersion:auth.row.owner_version,
                  resourceSet:auth.resourceSet,identity,invocationId:null,processIdentity:null,leases:auth.leases};
              },
              verifyStopped: async () => stopped(projectId,sourceOperationId),
            };
            const finalizer = createIntegrationRepairFinalizationService({
              atomic,repair:repairCandidates,operations:operationsForFinalization,inspector:finalizationInspector,driver:finalizationDriver,
              lock:options.lock,resources:finalizationResources,integrationResources,
              readSource:()=>atomic.transact('DagIntegration.repairSourceRead',tx=>tx.getGitOperation(projectId,sourceOperationId)),
              readSourcePlan:()=>atomic.transact('DagIntegration.repairSourcePlan',tx=>{
                const source=tx.getGitOperation(projectId,sourceOperationId);
                return tx.getIntegrationPlan(projectId,String(source.intent.budgetSnapshot?.sourcePlanId));
              }),
              readVerification:repair=>verificationStoreForFinalization.read(projectId,repair.request.repairId),
              readBaseline:()=>baseline.baseline,readBefore:()=>baseline.before,
              expectedFeatureRevision:(_repair,tx)=>tx === undefined
                ? atomic.transact('DagIntegration.repairFeatureRevision',tx=>context.authorize(tx,projectId,sourceOperationId).current.feature.revision)
                : context.authorize(tx,projectId,sourceOperationId).current.feature.revision,
              assertCurrent:(repair,operation,tx)=>{try {
                const current=tx === undefined ? atomic.transact('DagIntegration.repairAssertCurrent',tx=>context.authorize(tx,projectId,sourceOperationId))
                  : context.authorize(tx,projectId,sourceOperationId);
                return operation===null || (operation.intent.projectId===projectId && operation.intent.operationId===finalizationPlan.integrationId
                  && current.row.owner_id===repair.attempts.at(-1)?.ownerId);
              } catch { return false; }},
              authorize:(tx,repair,operation)=>{context.authorize(tx,projectId,sourceOperationId);return operation.intent.projectId===projectId;},
              nowUtcMs:now, deferIntegrationPublication:true,
            });
            const finalized=await finalizer.finalize({projectId,repairId,attemptId:attempt.attemptId});
            if (finalized.outcome!=='committed' && finalized.outcome!=='no_change') integrationFailure(finalized.reason ?? 'integration_commit_failed');
            const repairedFacts = await finalizationDriver.open(current.baseline,()=>outside()).facts();
            const repairedInspection = await finalizationInspector.inspect(current.baseline);
            if (repairedInspection.statusPorcelainBase64 !== '' || !await stopped(projectId,sourceOperationId)) integrationFailure('repair_workspace_changed');
            atomic.transact('DagIntegration.recordRepairedStep',tx=>{
              context.authorize(tx,projectId,sourceOperationId);
              const before = journal.read(tx,projectId,sourceOperationId);
              if (!before || !finalized.operation) integrationFailure('repair_merge_step_mismatch');
              const original = tx.getGitOperation(projectId,sourceOperationId);
              journal.append(tx,projectId,sourceOperationId,original.revision,
                repairedIntegrationStep(original,before,finalized.operation,repairedFacts));
            });
            // The normal reconciler verifies the repaired parents and continues the frozen merge order.
            await ensure(projectId,attempt.runId);
            atomic.transact('DagIntegration.releaseRepairDispatch',tx=>{
              const live = tx.getExecutionRun(projectId,attempt.runId);
              if (!readRunExecutionBaseline(db,live) || !attempt.dispatch) integrationFailure('integration_not_verified');
              const batch = tx.getExecutionBatch(projectId,live.batchId);
              createSqliteExecutionSlotAccess(session,{nowUtcMs:now,capacity:resolveApprovedBatchConcurrency(batch.configSnapshot)})
                .releaseInTransaction({projectId,slotId:attempt.dispatch.slotId,claimId:attempt.dispatch.claimId,
                  claimVersion:attempt.dispatch.claimVersion,ownerId:attempt.ownerId,hostInstanceId:attempt.hostInstanceId});
              db.prepare("UPDATE run_dispatch_claims SET state='released',settled_at=?,revision=revision+1,updated_at=? WHERE project_id=? AND id=? AND state='held'")
                .run(now(),now(),projectId,attempt.dispatch.claimId);
            });
            options.wake();
          },
          nowUtcMs:now,
        }).consume();
        return result;
      })();
      pendingRepairConsumers.set(key,work);
      void work.then(()=>undefined,()=>undefined).finally(()=>{
        if (pendingRepairConsumers.get(key)===work) pendingRepairConsumers.delete(key);
      });
      return work;
    },
    async consumeRepairForRun(projectId: string, runId: string): Promise<boolean> {
      const rows = db.prepare(`SELECT repair_id
        FROM integration_repair_authorizations WHERE project_id=? AND run_id=? ORDER BY created_at DESC,repair_id DESC LIMIT 1`)
        .all(projectId,runId) as {repair_id:string}[];
      if (rows.length===0 || db.prepare('SELECT 1 FROM run_execution_baselines WHERE project_id=? AND run_id=?').get(projectId,runId)) return false;
      for (const row of rows) {
        const baseline = db.prepare('SELECT 1 FROM run_execution_baselines WHERE project_id=? AND run_id=?').get(projectId,runId);
        if (baseline) continue;
        const auth = atomic.transact('DagIntegration.repairSchedulerAuth',tx=>repairAuthorizations.read(tx,projectId,row.repair_id));
        const source = atomic.transact('DagIntegration.repairSchedulerSource',tx=>tx.getGitOperation(projectId,auth.receipt.operationId));
        const existing = db.prepare(`SELECT attempt_id,owner_id,host_instance_id,execution_version FROM integration_repair_attempts
          WHERE project_id=? AND repair_id=?`).get(projectId,row.repair_id) as {attempt_id:string;owner_id:string;host_instance_id:string;execution_version:number}|undefined;
        const claim: IntegrationRepairAttemptClaim = existing ? {
          projectId,repairId:row.repair_id,attemptId:existing.attempt_id,ownerId:existing.owner_id,
          hostInstanceId:existing.host_instance_id,executionVersion:existing.execution_version,
        } : { projectId,repairId:row.repair_id,attemptId:randomUUID(),ownerId:auth.fence.ownerId,
          hostInstanceId:source.intent.hostInstanceId,executionVersion:auth.fence.ownerVersion };
        await this.prepareRepairContext(projectId,row.repair_id);
        const result = await this.consumeRepairRuntime(projectId,row.repair_id,claim);
        if (result.outcome === 'blocked') integrationFailure(result.reason);
      }
      return true;
    },
    authorizeRepair(value: unknown, fence: IntegrationRepairFence) {
      const request = validateGitAgentRepairRequest(value, { nowUtcMs: 0 });
      return atomic.transact('DagIntegration.authorizeRepair', tx => repairAuthorizations.authorize(tx, request, fence, () => {
        options.assertCanDispatch();
        context.authorize(tx, request.projectId, request.source.operationId);
      }));
    },
    readRepair(projectId: string, repairId: string) {
      return atomic.transact('DagIntegration.readRepair', tx => repairAuthorizations.read(tx, projectId, repairId));
    },
    /** Internal adapter construction only; no model start or resource release. */
    repairRuntime(authority: ProductionGitAgentAuthority) {
      if (!accepting || !options.runtimeFactory) integrationFailure('git_agent_driver_unavailable');
      options.assertCanDispatch();
      const adapter = options.runtimeFactory!(authority);
      if (!adapter || typeof adapter.start !== 'function') integrationFailure('git_agent_driver_invalid');
      return adapter;
    },
    capabilities: () => ({deterministic:'available' as const,verification:'available' as const,recovery:'available' as const,gitAgent:'available' as const}),
    async scan(){if(scanPromise)return scanPromise;scanPromise=(async()=>{
      const rows=db.prepare(`SELECT r.project_id,r.id FROM runs r WHERE r.status='queued' AND json_type(r.input_snapshot,'$.integrationAuthorization')='object'
        AND NOT EXISTS(SELECT 1 FROM run_execution_baselines b WHERE b.project_id=r.project_id AND b.run_id=r.id) ORDER BY r.id LIMIT 32`).all() as {project_id:string;id:string}[];
      for(const row of rows){try{await ensure(row.project_id,row.id);}catch{/* durable failed/quarantined evidence remains queryable */}}
    })();try{await scanPromise;}finally{scanPromise=undefined;}},
    // F-014: recovery proves old process groups gone before any new integration admission.
    async recover() {
      const rows=db.prepare(`SELECT project_id,operation_id FROM integration_execution_claims WHERE admission<>'settled' ORDER BY created_at LIMIT 129`)
        .all() as {project_id:string;operation_id:string}[];
      if(rows.length>128)integrationFailure('integration_recovery_limit');
      for(const row of rows) {
        if(!await stopped(row.project_id,row.operation_id)) {
          quarantine(row.project_id,row.operation_id,'stop_unconfirmed');integrationFailure('integration_stop_unconfirmed');
        }
        try {
          atomic.transact('DagIntegration.recoverResources', tx => {
            if (tx.getGitOperation(row.project_id, row.operation_id).status === 'pending')
              context.reauthorizeStopped(tx, row.project_id, row.operation_id);
          });
        } catch (error) {
          // A changed approval/input keeps this integration blocked, but does
          // not prevent the Host from serving unrelated projects and recovery.
          debugEvent('integration.recovery.blocked', { projectId: row.project_id, operationId: row.operation_id }, 'error', error);
        }
      }
    },
    activeCount(){return pending.size + pendingRepairContexts.size + pendingRepairConsumers.size;},
    enterQuiesce(){accepting=false;return{accepted:pending.size + pendingRepairContexts.size + pendingRepairConsumers.size};},
    async awaitQuiesce(budgetMs:number){let timer:ReturnType<typeof setTimeout>|undefined;try{await Promise.race([Promise.allSettled([...pending.values(),...pendingRepairContexts.values(),...pendingRepairConsumers.values()]),new Promise<void>(resolve=>{timer=setTimeout(resolve,budgetMs);})]);const active=pending.size + pendingRepairContexts.size + pendingRepairConsumers.size;return{confirmed:active===0,pending:active?['integration_in_progress']:[]};}finally{if(timer)clearTimeout(timer);}},
  };
}
