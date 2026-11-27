import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { SqliteStorageSession } from './sqlite/session.js';
import type { createSqliteBatchDeliveryContext } from './sqlite/batch-delivery-context.js';
import { batchDeliveryFailure as fail, batchDeliveryHash as hash } from './sqlite/batch-delivery-context.js';
import { createSqliteBatchFinalizationCandidateStore } from './sqlite/batch-finalization-candidate-store.js';
import { createSqliteGitIntegrationJournal } from './sqlite/git-integration-journal.js';
import { validateBatchRepairAuthorizationPayload, type BatchRepairAuthorizationResult } from '../ports/batch-repair-authorization.js';
import type { BatchDeliveryDependencies } from '../application/batch-delivery-commands.js';
import type { WorkspaceInspector } from '../ports/workspace-inspector.js';
import type { RuntimeCapabilityCatalog } from '../ports/runtime-capabilities.js';
import { validateRuntimeStrategyCapabilities } from '../ports/runtime-capabilities.js';

/** Explicit conflict grant. Admission preserves the failure and never starts a model or resets a Batch. */
export function createBatchRepairAuthorization(options:{session:SqliteStorageSession;
  context:ReturnType<typeof createSqliteBatchDeliveryContext>;inspector:WorkspaceInspector;
  capabilityCatalog:RuntimeCapabilityCatalog;assertCanDispatch():void;
  prove(current:ReturnType<ReturnType<typeof createSqliteBatchDeliveryContext>['snapshot']>):Promise<unknown>;
  nowUtcMs:()=>number;
}):NonNullable<BatchDeliveryDependencies['repairAuthorization']> {
  const {session,context,nowUtcMs:now}=options,db=session.database;
  const candidates=createSqliteBatchFinalizationCandidateStore(session,{nowUtcMs:now});
  const journal=createSqliteGitIntegrationJournal(session,{nowUtcMs:now});
  return { async authorize(input) {
    options.assertCanDispatch();
    const payload=validateBatchRepairAuthorizationPayload(inputToPayload(input));
    const initial=context.snapshot(input.projectId,payload.batchId);
    if(initial.batch.revision!==input.expectedBatchRevision || initial.phase.id!==payload.phaseId)fail('stale_revision');
    const readGrants = () => db.prepare(`SELECT a.authorization_id AS id, a.material,
        (SELECT json_extract(e.payload,'$.status') FROM batch_repair_events e WHERE e.project_id=a.project_id
          AND e.authorization_id=a.authorization_id AND e.event_key='finished') AS status,
        EXISTS(SELECT 1 FROM batch_repair_events e WHERE e.project_id=a.project_id
          AND e.authorization_id=a.authorization_id AND e.event_key='runtime-stopped'
          AND json_extract(e.payload,'$.confirmed')=1) AS stopped
      FROM batch_delivery_repair_authorizations a WHERE a.project_id=? AND json_extract(a.material,'$.payload.batchId')=?
      ORDER BY a.created_at,a.rowid`).all(input.projectId,payload.batchId) as
      {id:string;material:string;status:string|null;stopped:number}[];
    const frozen=context.atomic.transact('BatchRepair.failure',tx=>{
      const row=db.prepare('SELECT command_id FROM phase_delivery_candidates WHERE project_id=? AND batch_id=? AND id=?')
        .get(input.projectId,payload.batchId,payload.candidateId) as {command_id:string}|undefined;
      const candidate=row && candidates.read(input.projectId,payload.batchId,row.command_id);
      if(!candidate || candidate.revision!==payload.expectedCandidateRevision)fail('stale_revision');
      if(candidate.status!=='blocked' || candidate.integration?.status!=='blocked'
        || !['merge_conflict','integration_conflict'].includes(candidate.integration.reason ?? ''))fail('repair_requires_conflict');
      const operationRow=db.prepare("SELECT id FROM git_operations WHERE project_id=? AND json_extract(budget_snapshot,'$.batchCandidateId')=? ORDER BY created_at DESC LIMIT 1")
        .get(input.projectId,payload.candidateId) as {id:string}|undefined;
      if(!operationRow)fail('integration_candidate_missing');
      const operation=tx.getGitOperation(input.projectId,operationRow.id);
      const observation=journal.read(tx,input.projectId,operationRow.id);
      if(operation.status!=='failed' || !operation.workspacePreserved || observation?.outcome!=='blocked'
        || !observation.workspace || !['merge_conflict','integration_conflict'].includes(operation.reasonCode ?? ''))fail('failure_not_authorized');
      if(db.prepare('SELECT launch_id FROM batch_delivery_processes WHERE project_id=? AND operation_id=? AND stopped=0 LIMIT 1')
        .get(input.projectId,operationRow.id))fail('integration_stop_unconfirmed');
      const paths=[...observation.workspace.facts.unresolvedPaths].sort();
      if(!paths.length || !isDeepStrictEqual(paths,payload.writablePaths))fail('candidate_scope_mismatch');
      const budget=payload.budget,parent=initial.batch.budgetSnapshot.batch;
      const grants=readGrants();
      const reserved=grants.reduce((sum,row)=>{
        const previous=JSON.parse(row.material).payload.budget;
        return {attempts:sum.attempts+previous.remainingAttempts,tokens:sum.tokens+previous.remainingTokens};
      },{attempts:0,tokens:0});
      const extension = payload.extendAfterAuthorizationId !== undefined;
      if (extension && (reserved.attempts !== 3 || grants.at(-1)?.id !== payload.extendAfterAuthorizationId
        || !grants.every(grant => grant.status === 'blocked' && grant.stopped === 1))) fail('repair_extension_not_eligible');
      if(budget.deadlineUtcMs>initial.batch.deadlineAtUtcMs || budget.deadlineUtcMs<=now()
        || budget.remainingRuntimeMs>budget.deadlineUtcMs-now()
        || reserved.attempts+budget.remainingAttempts>(extension ? 4 : 3)
        || budget.remainingAttempts>parent.maxTotalAttempts-initial.batch.attemptsCreated-reserved.attempts
        || budget.remainingAttempts>parent.maxRuntimeStarts-initial.batch.runtimeStarts-reserved.attempts
        || parent.maxCostTotal!==undefined)fail('budget_exhausted');
      if(parent.maxTokenTotal!==undefined) {
        let used=0;
        for(const row of db.prepare('SELECT a.usage_summary FROM attempts a JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id WHERE r.project_id=? AND r.batch_id=?')
          .all(input.projectId,payload.batchId) as {usage_summary:string|null}[]) {
          const usage=row.usage_summary && JSON.parse(row.usage_summary);
          if(!Number.isSafeInteger(usage?.inputTokens) || !Number.isSafeInteger(usage?.outputTokens)
            || usage.inputTokens<0 || usage.outputTokens<0)fail('usage_unknown');
          used+=usage.inputTokens+usage.outputTokens;
        }
        if(!Number.isSafeInteger(used) || budget.remainingTokens>parent.maxTokenTotal-used-reserved.tokens)fail('budget_exhausted');
      }
      const selected=payload.strategy ?? initial.settings.strategies.modelMap.high?.strategy;
      if(!selected)fail('git_agent_strategy_missing');
      const strategy={runtime:selected.runtime,provider:selected.provider,model:selected.model,
        ...(selected.credentialRef===undefined?{}:{credentialRef:selected.credentialRef}),
        ...(selected.endpointRef===undefined?{}:{endpointRef:selected.endpointRef})};
      validateRuntimeStrategyCapabilities(strategy,options.capabilityCatalog,{operation:'BatchRepair.authorize'},'strategy');
      if(strategy.runtime!=='pi')fail('production_pi_strategy_required');
      return {candidate,operation,observation,strategy,grants};
    });
    await options.prove(initial);
    const inspected=await options.inspector.inspect({repositoryBindingId:initial.binding.id,repositoryBindingRevision:initial.binding.bindingRevision,
      repoIdentity:initial.binding.repoIdentity,canonicalPath:frozen.operation.intent.worktreePath,
      gitCommonDir:initial.binding.gitCommonDir!,branch:'HEAD',baseCommit:frozen.candidate.targetBaseline});
    if(inspected.repository.headCommit!==frozen.observation.workspace!.currentHead)fail('repair_workspace_changed');
    const paths=Buffer.from(inspected.statusPorcelainBase64,'base64').toString('utf8').split('\0').filter(Boolean)
      .filter(line=>line.slice(0,2).includes('U') || ['AA','DD'].includes(line.slice(0,2))).map(line=>line.slice(3)).sort();
    if(!isDeepStrictEqual(paths,payload.writablePaths))fail('repair_conflict_scope_changed');
    const material={schemaVersion:1,projectId:input.projectId,actorId:input.actorId,commandId:input.commandId,
      batchRevision:initial.batch.revision,payload,strategy:frozen.strategy,contextDigest:hash(initial),
      operationId:frozen.operation.intent.operationId,operationDigest:frozen.operation.intentDigest,
      observationDigest:hash(frozen.observation),inspection:inspected};
    const authorizationDigest=hash(material);
    const authorizationId=createHash('sha256').update(`batch-repair:${input.projectId}:${payload.candidateId}`).digest('hex');
    const result:BatchRepairAuthorizationResult={schemaVersion:1,projectId:input.projectId,batchId:payload.batchId,
      candidateId:payload.candidateId,candidateRevision:payload.expectedCandidateRevision,
      authorizationId,authorizationDigest,status:'authorized',runtimeExecuted:false};
    return context.atomic.transact('BatchRepair.authorize',tx=>{
      options.assertCanDispatch();
      if(!isDeepStrictEqual(context.read(tx,input.projectId,payload.batchId),initial))fail('batch_delivery_inputs_changed');
      if(!isDeepStrictEqual(readGrants(),frozen.grants))fail('batch_repair_authorizations_changed');
      const source=tx.getGitOperation(input.projectId,frozen.operation.intent.operationId);
      if(!isDeepStrictEqual(source,frozen.operation))fail('source_identity_changed');
      if(db.prepare('SELECT launch_id FROM batch_delivery_processes WHERE project_id=? AND operation_id=? AND stopped=0 LIMIT 1')
        .get(input.projectId,source.intent.operationId))fail('integration_stop_unconfirmed');
      const candidate=candidates.read(input.projectId,payload.batchId,frozen.candidate.commandId);
      if(!isDeepStrictEqual(candidate,frozen.candidate))fail('stale_revision');
      if(db.prepare('SELECT authorization_id FROM batch_delivery_repair_authorizations WHERE project_id=? AND candidate_id=?')
        .get(input.projectId,payload.candidateId))fail('repair_already_authorized');
      db.prepare('INSERT INTO batch_delivery_repair_authorizations(project_id,authorization_id,candidate_id,command_id,operation_id,material,result,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(input.projectId,authorizationId,payload.candidateId,input.commandId,source.intent.operationId,JSON.stringify(material),JSON.stringify(result),now());
      return result;
    });
  } };
}

function inputToPayload(input:Parameters<NonNullable<BatchDeliveryDependencies['repairAuthorization']>['authorize']>[0]) {
  const {projectId:_p,commandId:_c,expectedBatchRevision:_b,actorId:_a,...payload}=input;
  return payload;
}
