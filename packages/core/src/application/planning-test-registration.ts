import { createHash } from 'node:crypto';
import type { PlanningTaskVerificationIntent } from '../ports/planning-candidates.js';
import { checkAvailableForTask, type ConfirmedTaskVerificationPolicy } from '../ports/task-verification-policy.js';
import { scopedPlanningTaskId } from './planning-task-identities.js';

export function planningTestBindingStatus(policy: ConfirmedTaskVerificationPolicy | undefined, projectId: string,
  featureId: string, item: PlanningTaskVerificationIntent): 'available' | 'registration_required' | 'review_required' | 'policy_changed' {
  const bindings = policy?.taskChecksByFeature?.[featureId];
  const taskId = bindings && Object.hasOwn(bindings, item.taskId) ? item.taskId : scopedPlanningTaskId(projectId, featureId, item.taskId);
  const checks = policy?.checkDefinitions?.filter(check => bindings?.[taskId]?.includes(check.checkKey)
    && checkAvailableForTask(policy, check, featureId, taskId)) ?? [];
  if (item.intent?.kind === 'new_test') {
    return item.intent.targets.every(target => checks.some(check => check.required && check.argv.some(arg =>
      (check.cwdRef === null ? arg : `${check.cwdRef}/${arg}`) === target))) ? 'available' : 'registration_required';
  }
  if (item.intent?.kind === 'static_review') return checks.some(check => check.required) ? 'available' : 'review_required';
  if (item.checkRefs.length === 0) return 'registration_required';
  return item.checkRefs.every(ref => policy?.checkDefinitions?.some(check => check.checkKey === ref
    && checkAvailableForTask(policy, check, featureId, taskId)))
    && item.moduleRefs.every(ref => policy?.modules?.some(module => module.moduleKey === ref)) ? 'available' : 'policy_changed';
}

export class PlanningTestRegistrationError extends Error {
  constructor(readonly reason: string, readonly taskId: string) { super(reason); }
}

/** Only copy a previously confirmed scoped runner; candidates supply paths, never commands. */
export function registerPlanningTests(policy: ConfirmedTaskVerificationPolicy, featureId: string,
  intents: readonly PlanningTaskVerificationIntent[], mapping: Readonly<Record<string, string>>): ConfirmedTaskVerificationPolicy {
  const intentTaskIds = new Set(intents.map(item => item.taskId));
  for (const taskId of Object.keys(mapping)) {
    if (!intentTaskIds.has(taskId)) throw new PlanningTestRegistrationError('planning_test_binding_missing', taskId);
  }
  const checks = [...policy.checkDefinitions ?? []];
  const taskIds = new Set(Object.values(mapping));
  const bindings = Object.fromEntries(Object.entries(policy.taskChecksByFeature?.[featureId] ?? {}).filter(([id]) => taskIds.has(id)));
  const featureRefs = new Set(policy.featureChecksByFeature?.[featureId] ?? policy.featureChecks ?? []);
  const template = checks.find(check => check.required && check.kind === 'command' && check.cwdRef === null
    && check.argv.length >= 4 && /(?:^|\/)scoped-check\.js$/.test(check.argv[1]!)
    && check.argv[2] === check.checkKey && check.argv[0]!.startsWith('/') && check.argv[1]!.startsWith('/'));
  for (const item of intents) {
    const taskId = mapping[item.taskId];
    const fail = (reason: string): never => { throw new PlanningTestRegistrationError(reason, taskId ?? item.taskId); };
    if (!taskId) fail('planning_test_task_unmapped');
    if (item.intent?.kind === 'new_test') {
      if (!template) fail('planning_test_runner_not_configured');
      const targets = [...item.intent.targets];
      if (!targets.length || targets.some(path => !/^test\/[\w./-]+\.test\.[cm]?[jt]sx?$/.test(path)
        || path.split('/').some(part => !part || part === '.' || part === '..'))) fail('planning_test_target_invalid');
      const key = 'planned-' + createHash('sha256').update(JSON.stringify([featureId, taskId, targets])).digest('hex').slice(0, 32);
      const definition = { ...template!, checkKey: key, scope: 'task' as const,
        argv: [...template!.argv.slice(0, 2), key, ...targets], requirementRefs: [taskId!] };
      const existing = checks.find(check => check.checkKey === key);
      if (existing && JSON.stringify(existing) !== JSON.stringify(definition)) fail('planning_test_check_conflict');
      if (!existing) checks.push(definition);
      bindings[taskId!] = [key];
      featureRefs.add(key);
    } else {
      const refs = item.intent?.kind === 'static_review' ? bindings[taskId!] ?? [] : item.checkRefs;
      if (!refs.length || !refs.some(ref => checks.some(check => check.checkKey === ref && check.required))
        || refs.some(ref => !checks.some(check => check.checkKey === ref && checkAvailableForTask(policy, check, featureId, taskId)))) {
        fail(item.intent?.kind === 'static_review' ? 'task_static_review_required' : 'planning_test_check_unavailable');
      }
      bindings[taskId!] = [...refs];
      for (const ref of refs) featureRefs.add(ref);
    }
  }
  return { ...policy, checkDefinitions: checks,
    taskChecksByFeature: { ...policy.taskChecksByFeature, [featureId]: bindings },
    ...(policy.featureChecksByFeature === undefined ? {} : {
      featureChecksByFeature: { ...policy.featureChecksByFeature, [featureId]: [...featureRefs] } }) };
}
