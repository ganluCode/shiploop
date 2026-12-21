import type { ExecutionPreflight, ExecutionPreflightIssue, ExecutionReadinessProbe } from '../ports/execution-preflight.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import { createSqlitePlanAccess } from './sqlite/plan-store.js';
import { createSqliteStateAccess, transactSqliteConsistentRead } from './sqlite/state-store.js';
import type { ProjectProfileStore } from '../ports/project-profile-store.js';
import { mergeEffectiveSettings } from '../application/effective-settings.js';
import { localTaskChecks, featureCheckRefs, taskCheckBindings } from '../ports/task-verification-policy.js';
import { resolveDeliveryPolicyForUse } from '../ports/delivery-policy.js';
import { validateTaskExecutionConfig } from '../application/task-strategy-selection.js';
import { resolveTaskRuntimeStrategy } from '../application/task-runtime-strategy.js';
import { resolveCurrentCheckPolicyDigest } from '../application/plan-approval-verification.js';
import { evaluatePlanApprovalValidity } from '../ports/plan-approval-verification.js';
import { debugEvent } from '../application/execution-debug.js';
import { inspectInputPrerequisites } from './fs/input-prerequisites.js';
import { validatePlanningCandidatePayload } from '../ports/planning-candidates.js';
import { bindPlanningTaskIdentities } from '../application/planning-task-identities.js';
import { createHash } from 'node:crypto';
import { readUncreatedWorkspaceProof } from './sqlite/uncreated-workspace.js';
import { checkFrozenDependencies } from '../application/managed-document-dependencies.js';
import { bindDesignCriteria } from '../application/design-bindings.js';
import { PublicError } from '../ports/commands.js';

export function createExecutionPreflight(options: { session: SqliteStorageSession; profileStore: ProjectProfileStore;
  inspect: ExecutionReadinessProbe;
  documentChanges?: import('./sqlite/managed-documents.js').ManagedDocuments['changes'];
  readInput?: (projectId: string, artifactId: string) => Promise<Uint8Array>;
  inspectResources?: (projectId: string) => Promise<unknown> }): ExecutionPreflight {
  const views = createSqlitePlanAccess(options.session, { profileStore: options.profileStore });
  const state = createSqliteStateAccess(options.session);
  return async (projectId, featureIds, context) => {
    const issues: ExecutionPreflightIssue[] = [];
    for (const featureId of [...new Set(featureIds)]) {
      const add = (stage: string, reason: string, taskId?: string, inputPath?: string) => {
        debugEvent('entry.preflight.rejected', { projectId, featureId, stage, reason, taskId, inputPath });
        issues.push({ kind: 'execution_preflight', featureId, stage, reason,
          ...(taskId ? { taskId } : {}), ...(inputPath ? { inputPath } : {}) });
      };
      const view = views.readExecutionInputPreparationView(projectId, featureId);
      if (!view) { add('input', 'feature_not_found'); continue; }
      if (!view.profile) add('profile', 'profile_not_confirmed');
      const approval = evaluatePlanApprovalValidity({planDigest:view.feature.planDigest,planStatus:view.feature.planStatus,
        taskCount:view.tasks.length,decisions:view.approvals,currentCheckPolicyDigest:resolveCurrentCheckPolicyDigest(view.settings.global,view.settings.project,
          {featureId,taskIds:view.tasks.map(task=>task.id),planDigest:view.feature.planDigest,decisions:view.approvals})});
      if (!approval.valid) add('approval', approval.reason);
      const settings = mergeEffectiveSettings({ global: view.settings.global, project: view.settings.project });
      const policy = settings.policies.verification?.value;
      const plannedIntents = new Map<string, ReturnType<typeof validatePlanningCandidatePayload>['taskVerification'][number]>();
      if (options.readInput) {
        const candidate = options.session.database.prepare(`SELECT candidate_artifact_id AS id, candidate_content_hash AS hash
          FROM planning_contexts WHERE project_id=? AND feature_id=? AND status='applied'
          ORDER BY applied_revision DESC LIMIT 1`).get(projectId, featureId) as { id: string; hash: string } | undefined;
        if (candidate) {
          try {
            const bytes = await options.readInput(projectId, candidate.id);
            if (createHash('sha256').update(bytes).digest('hex') !== candidate.hash) throw new Error('candidate_hash_mismatch');
            const plan = validatePlanningCandidatePayload(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
            if (plan.projectId !== projectId || plan.featureId !== featureId) throw new Error('candidate_identity_mismatch');
            if (plan.taskVerification.some(intent => intent.intent !== undefined)) {
              const applied = transactSqliteConsistentRead(options.session, 'ExecutionPreflight.planningBindings', () =>
                bindPlanningTaskIdentities({ getTaskFeatureLinks: ids => views.getTaskFeatureLinksInTransaction(ids) },
                  projectId, featureId, plan.plan));
              if (applied.plan.planDigest === view.feature.planDigest) {
                for (const intent of plan.taskVerification) plannedIntents.set(applied.mapping[intent.taskId]!, intent);
              }
            }
          } catch {
            add('verification', 'planning_verification_intent_unavailable');
          }
        }
      }
      if (!featureCheckRefs(policy, featureId).length) add('verification', 'feature_check_scope_missing');
      const delivery = resolveDeliveryPolicyForUse(settings.policies.deliveryPolicy?.value);
      if (delivery.status !== 'ready') add('delivery', delivery.reason);
      const strategies: Parameters<ExecutionReadinessProbe>[0]['strategies'][number][] = [];
      const workspace = options.session.database.prepare('SELECT id,canonical_path FROM managed_workspaces WHERE project_id=? AND feature_id=?')
        .get(projectId, featureId) as { id: string; canonical_path: string } | undefined;
      const uncreated = workspace && transactSqliteConsistentRead(options.session, 'ExecutionPreflight.uncreatedWorkspace', () =>
        readUncreatedWorkspaceProof(options.session, projectId, workspace.id));
      const passedTaskIds = new Set(view.tasks.filter(task => task.status === 'passed').map(task => task.id));
      const waitingTaskIds = new Set(view.dependencies
        .filter(edge => !passedTaskIds.has(edge.dependsOnId)).map(edge => edge.taskId));
      for (const task of view.tasks.filter(task => task.status === 'pending' || task.status === 'failed')) {
        // Upstream tasks can supply files before this task reaches the dispatch frontier.
        if (workspace && !uncreated && !waitingTaskIds.has(task.id)) {
          const paths = policy?.inputPrerequisitesByTask?.[task.id] ?? [];
          for (const issue of await inspectInputPrerequisites(workspace.canonical_path, paths)) {
            add('input', issue.reason, task.id, issue.path);
          }
        }
        const checks = localTaskChecks(policy ?? {}, task.id, featureId);
        const intent = plannedIntents.get(task.id);
        const bindings = taskCheckBindings(policy ?? {}, featureId);
        if (intent?.intent && (!bindings || !Object.hasOwn(bindings, task.id))) {
          add('verification', intent.intent.kind === 'new_test' ? 'task_test_registration_required'
            : intent.intent.kind === 'static_review' ? 'task_static_review_required' : 'task_check_binding_required', task.id);
        } else if (intent?.intent?.kind === 'reuse' && intent.checkRefs.some(ref => !checks.some(check => check.checkKey === ref))) {
          add('verification', 'task_check_binding_changed', task.id);
        } else if (intent?.intent?.kind === 'new_test') {
          for (const target of intent.intent.targets) {
            if (!checks.some(check => check.required && check.argv.some(arg =>
              (check.cwdRef === null ? arg : `${check.cwdRef}/${arg}`) === target))) {
              add('verification', 'task_test_target_not_bound', task.id, target);
            }
          }
        } else if (!checks.some(check => check.required)) add('verification', 'task_check_policy_missing', task.id);
        try {
          const config = validateTaskExecutionConfig(resolveTaskRuntimeStrategy(task, view.settings, view.feature).executionConfig, 'ExecutionPreflight');
          strategies.push({ taskId: task.id, preferred: true, strategy: config });
          for (const strategy of config.fallbacks ?? []) strategies.push({ taskId: task.id, preferred: false, strategy });
        } catch { add('runtime', 'task_strategy_invalid', task.id); }
      }
      let managedContext: string | undefined;
      for (const ref of new Map([...view.feature.sourceRefs, ...view.tasks.flatMap(task => task.requirementsRefs)].map(ref => [ref.artifactId, ref])).values()) {
        try {
          const input = transactSqliteConsistentRead(options.session, 'ExecutionPreflight.inputs',
            () => views.getArtifactInputRefInTransaction(projectId, ref.artifactId));
          if (ref.contentHash && ref.contentHash !== input.contentHash) add('input', 'required_input_content_changed');
          if (options.readInput) {
            const content = await options.readInput(projectId, ref.artifactId);
            if (input.locator.startsWith('managed-documents/contexts/')) {
              if (managedContext !== undefined) add('documents', 'managed_document_context_ambiguous');
              managedContext = new TextDecoder('utf-8', {fatal:true}).decode(content);
              try {
                await checkFrozenDependencies(managedContext);
                const snapshot = JSON.parse(managedContext);
                if (snapshot.designBindings) {
                  const bindings = bindDesignCriteria(snapshot.documents, view.tasks, taskCheckBindings(policy ?? {}, featureId) ?? {});
                  const canonical = (items: typeof bindings) => JSON.stringify([...items].sort((a,b) =>
                    a.taskId.localeCompare(b.taskId) || a.criterionId.localeCompare(b.criterionId)));
                  if (canonical(bindings) !== canonical(snapshot.designBindings)) add('documents', 'design_bindings_changed');
                }
              }
              catch (error) {
                const details = error instanceof PublicError ? error.details : undefined;
                add('documents', typeof details?.reason === 'string' ? details.reason : 'managed_document_context_invalid',
                  undefined, typeof details?.target === 'string' ? details.target : undefined);
              }
              if (!context?.runId && options.documentChanges) {
                const diff = await options.documentChanges(projectId, featureId, managedContext);
                if (diff.pending) add('documents', 'managed_documents_changed', undefined, diff.changes[0]?.path);
              }
            }
          }
        } catch (error) {
          add('input', 'required_input_unavailable');
          debugEvent('entry.input.failure', { projectId, featureId }, 'error', error);
        }
      }
      if (!managedContext && options.readInput && options.session.database.prepare(
        "SELECT 1 FROM feature_document_sources WHERE project_id=? AND feature_id=? AND role='prd'").get(projectId, featureId)) {
        add('documents', 'managed_document_context_missing');
      }
      try { await options.inspectResources?.(projectId); } catch { add('resources', 'selected_resources_invalid'); }
      const binding = state.getRepositoryBinding(projectId);
      try {
        for (const issue of await options.inspect({ projectId, featureId, sourceRoot: binding.canonicalPath, strategies,
          ...(managedContext === undefined ? {} : { managedContext }) })) {
          issues.push({ kind: 'execution_preflight', featureId, ...issue });
        }
      } catch { add('runtime', 'offline_inspection_failed'); }
    }
    return issues.filter((issue, index) => issues.findIndex(other => JSON.stringify(other) === JSON.stringify(issue)) === index);
  };
}
