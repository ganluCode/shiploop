import type { FeatureCloseoutKey } from '../ports/feature-closeout.js';
import { FeatureCloseoutPreparationError } from '../ports/feature-closeout.js';
import type { FeatureVerificationInput } from '../ports/feature-verification.js';
import { computeFeatureCheckPolicyDigest } from '../ports/plan-approval-verification.js';
import { validateConfirmedTaskVerificationPolicy } from '../ports/task-verification-policy.js';
import { createFeatureVerificationCoordinator, type FeatureVerificationOptions } from './feature-verification.js';
import { buildFeatureCloseoutPlan } from './feature-closeout-plan.js';
import type { VerificationPolicyV2 } from '../ports/settings-schema.js';

/** Connects first-time closeout to the existing fenced Verifier, never to retryFinal. */
export function createFeatureCloseoutVerifier(options: {
  coordinator: Omit<FeatureVerificationOptions, 'buildPlan'>;
  /** checkKeys must be the trusted union of this Feature's persisted Task checks. */
  prepare(key: FeatureCloseoutKey): Promise<{ inputDigest: string; checkKeys: readonly string[]; input: FeatureVerificationInput;
    taskIds?: readonly string[]; approvedPolicy?: VerificationPolicyV2 }>;
  verifyEvidence(projectId: string, batchId: string): Promise<boolean>;
}) {
  return {
    async verify(key: FeatureCloseoutKey): Promise<{ passed: boolean; evidenceRef: string; reason: string; repairable: boolean }> {
      const prepared = await options.prepare(key);
      const { input } = prepared;
      let policy;
      try { policy = validateConfirmedTaskVerificationPolicy(input.policy, { operation: 'FeatureCloseout.verify' }); }
      catch { throw new FeatureCloseoutPreparationError('feature_check_policy_invalid'); }
      const scope = { featureId: key.featureId, taskIds: prepared.taskIds ?? [] };
      const policyMatches = computeFeatureCheckPolicyDigest(policy) === input.policyDigest
        || computeFeatureCheckPolicyDigest(policy, scope) === input.policyDigest
        || prepared.approvedPolicy !== undefined && computeFeatureCheckPolicyDigest(prepared.approvedPolicy) === input.policyDigest
          && computeFeatureCheckPolicyDigest(prepared.approvedPolicy, scope) === computeFeatureCheckPolicyDigest(policy, scope);
      if (prepared.inputDigest !== key.inputDigest || input.projectId !== key.projectId
        || input.runId !== key.runId || input.featureId !== key.featureId
        || !policyMatches) {
        throw new FeatureCloseoutPreparationError('closeout_verification_identity_changed');
      }
      const plan = buildFeatureCloseoutPlan(input.policy, prepared.checkKeys, key.featureId);
      if (plan.status !== 'ready') throw new FeatureCloseoutPreparationError('feature_check_scope_missing');
      const coordinator = createFeatureVerificationCoordinator({ ...options.coordinator, buildPlan: () => plan });
      const result = await coordinator.run({ ...input, environmentSummary: { ...input.environmentSummary,
        featureCheckScope: { kind: 'feature-task-union', checkKeys: [...plan.selectedCheckKeys] } } });
      if (!result.batchId) {
        // Only known prelaunch gates are retryable preparation failures. An
        // executor exception may follow a process start and remains uncertain.
        if (result.status === 'blocked') {
          switch (result.reason) {
            case 'stop_unconfirmed': throw new FeatureCloseoutPreparationError('feature_stop_unconfirmed');
            case 'workspace_unavailable': throw new FeatureCloseoutPreparationError('feature_workspace_unavailable');
            case 'tasks_not_passed': throw new FeatureCloseoutPreparationError('feature_tasks_not_passed');
            case 'full_plan_unavailable': throw new FeatureCloseoutPreparationError('feature_check_plan_unavailable');
          }
        }
        if (result.status === 'invalid' && result.reason === 'identity_changed') {
          throw new FeatureCloseoutPreparationError('closeout_verification_identity_changed');
        }
        throw new Error(`closeout_verification_${result.reason}`);
      }
      const intact = await options.verifyEvidence(key.projectId, result.batchId);
      return { passed: intact && result.status === 'passed' && !result.invalidated,
        evidenceRef: result.batchId, reason: intact ? result.reason : 'verification_evidence_invalid',
        repairable: intact && result.status === 'failed' && !result.invalidated
          && result.execution !== undefined && result.execution.results.every(check => check.status === 'passed' || check.status === 'failed') };
    },
  };
}
