import type { ExecutionPreflight, ExecutionPreflightIssue, ExecutionReadinessProbe } from '../ports/execution-preflight.js';
import type { SqliteStorageSession } from './sqlite/session.js';
import { createSqlitePlanAccess } from './sqlite/plan-store.js';
import { createSqliteStateAccess, transactSqliteConsistentRead } from './sqlite/state-store.js';
import type { ProjectProfileStore } from '../ports/project-profile-store.js';
import { mergeEffectiveSettings } from '../application/effective-settings.js';
import { localTaskChecks, featureCheckRefs } from '../ports/task-verification-policy.js';
import { resolveDeliveryPolicyForUse } from '../ports/delivery-policy.js';
import { validateTaskExecutionConfig } from '../application/task-strategy-selection.js';
import { resolveCurrentCheckPolicyDigest } from '../application/plan-approval-verification.js';
import { evaluatePlanApprovalValidity } from '../ports/plan-approval-verification.js';

export function createExecutionPreflight(options: { session: SqliteStorageSession; profileStore: ProjectProfileStore;
  inspect: ExecutionReadinessProbe;
  readInput?: (projectId: string, artifactId: string) => Promise<Uint8Array>;
  inspectResources?: (projectId: string) => Promise<unknown> }): ExecutionPreflight {
  const views = createSqlitePlanAccess(options.session, { profileStore: options.profileStore });
  const state = createSqliteStateAccess(options.session);
  return async (projectId, featureIds) => {
    const issues: ExecutionPreflightIssue[] = [];
    for (const featureId of [...new Set(featureIds)]) {
      const add = (stage: string, reason: string, taskId?: string) => issues.push({ kind: 'execution_preflight', featureId, stage, reason,
        ...(taskId ? { taskId } : {}) });
      const view = views.readExecutionInputPreparationView(projectId, featureId);
      if (!view) { add('input', 'feature_not_found'); continue; }
      if (!view.profile) add('profile', 'profile_not_confirmed');
      const approval = evaluatePlanApprovalValidity({planDigest:view.feature.planDigest,planStatus:view.feature.planStatus,
        taskCount:view.tasks.length,decisions:view.approvals,currentCheckPolicyDigest:resolveCurrentCheckPolicyDigest(view.settings.global,view.settings.project,
          {featureId,taskIds:view.tasks.map(task=>task.id),planDigest:view.feature.planDigest,decisions:view.approvals})});
      if (!approval.valid) add('approval', approval.reason);
      const settings = mergeEffectiveSettings({ global: view.settings.global, project: view.settings.project });
      const policy = settings.policies.verification?.value;
      if (!featureCheckRefs(policy, featureId).length) add('verification', 'feature_check_scope_missing');
      const delivery = resolveDeliveryPolicyForUse(settings.policies.deliveryPolicy?.value);
      if (delivery.status !== 'ready') add('delivery', delivery.reason);
      const strategies: Parameters<ExecutionReadinessProbe>[0]['strategies'][number][] = [];
      for (const task of view.tasks.filter(task => task.status === 'pending' || task.status === 'failed')) {
        if (!localTaskChecks(policy ?? {}, task.id).some(check => check.required)) add('verification', 'task_check_policy_missing', task.id);
        try {
          const config = validateTaskExecutionConfig(task.executionConfig, 'ExecutionPreflight');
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
            }
          }
        } catch (error) {
          add('input', 'required_input_unavailable');
        }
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
