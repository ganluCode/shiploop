import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connectToHost } from '../packages/host/dist/index.js';
import { registerPlanningTests } from '../packages/core/dist/application/planning-test-registration.js';

// Repair applied legacy candidates through public CAS commands; no database access or execution.
const args = process.argv.slice(2);
const allowed = new Set(['--project', '--feature', '--candidate', '--data-root', '--yaml', '--apply']);
const values = new Map();
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (!allowed.has(key) || values.has(key)) throw new Error('invalid_argument');
  if (key === '--apply') values.set(key, true);
  else { const value = args[++i]; if (!value || value.startsWith('--')) throw new Error('argument_value_required'); values.set(key, value); }
}
for (const key of ['--project', '--feature', '--candidate', '--data-root']) if (!values.has(key)) throw new Error(`required:${key}`);
const projectId = values.get('--project'), featureId = values.get('--feature');
const client = await connectToHost({ canonicalRoot: values.get('--data-root') });
const done = receipt => { if (receipt.status !== 'completed') throw new Error(JSON.stringify({ status: receipt.status, error: receipt.error, commandId: receipt.commandId })); return receipt; };
try {
  const detail = await client.getFeature(featureId);
  const published = await client.getPlanningCandidate(projectId, values.get('--candidate'));
  if (detail.feature.projectId !== projectId || published.context.featureId !== featureId
    || published.context.status !== 'applied' || published.candidate.state !== 'published') throw new Error('applied_candidate_required');
  const candidate = published.candidate;
  const tasks = new Map(detail.tasks.map(task => [task.id, task]));
  if (tasks.size !== candidate.plan.tasks.length || detail.tasks.some(task => task.status !== 'pending')) throw new Error('unstarted_plan_required');
  const mapping = Object.fromEntries(candidate.plan.tasks.map(task => {
    const derived = 'task-' + createHash('sha256').update(JSON.stringify(['shiploop:planning-task:v1', projectId, featureId, task.id])).digest('hex');
    const actual = tasks.has(task.id) ? task.id : derived;
    if (tasks.get(actual)?.title !== task.title) throw new Error('candidate_task_mapping_changed');
    return [task.id, actual];
  }));
  const runs = await client.listRuns(projectId, { featureId });
  if (runs.nextCursor || runs.records.some(run => run.purpose === 'execute')) throw new Error('execution_history_requires_review');
  const settings = await client.getProjectSettings(projectId);
  const policy = registerPlanningTests(settings.payload.policies?.verification ?? {}, featureId, candidate.taskVerification, mapping);
  const yamlPath = values.get('--yaml');
  let yamlDocument, yamlOriginal;
  if (yamlPath) {
    const { parseDocument } = createRequire(new URL('../packages/cli/package.json', import.meta.url))('yaml');
    yamlOriginal = readFileSync(yamlPath, 'utf8');
    yamlDocument = parseDocument(yamlOriginal);
    if (yamlDocument.errors.length || yamlDocument.warnings.length) throw new Error('invalid_yaml');
    const local = yamlDocument.toJS();
    const localPolicy = local.policies?.verification ?? {};
    const registered = registerPlanningTests(localPolicy, featureId, candidate.taskVerification, mapping);
    const prefix = ['policies', 'verification'];
    const existingKeys = new Set((localPolicy.checkDefinitions ?? []).map(check => check.checkKey));
    for (const check of registered.checkDefinitions) if (!existingKeys.has(check.checkKey)) {
      yamlDocument.addIn([...prefix, 'checkDefinitions'], check);
    }
    yamlDocument.setIn([...prefix, 'taskChecksByFeature', featureId], registered.taskChecksByFeature[featureId]);
    if (registered.featureChecksByFeature) yamlDocument.setIn([...prefix, 'featureChecksByFeature', featureId], registered.featureChecksByFeature[featureId]);
  }
  console.log(JSON.stringify({ mode: values.has('--apply') ? 'apply' : 'preview', projectId, featureId,
    settingsRevision: settings.revision, featureRevision: detail.feature.revision,
    taskCount: Object.keys(mapping).length, bindings: policy.taskChecksByFeature[featureId], yamlSync: Boolean(yamlDocument) }));
  if (values.has('--apply')) {
    const current = await client.getFeature(featureId);
    if (current.feature.revision !== detail.feature.revision || current.feature.planDigest !== detail.feature.planDigest) throw new Error('feature_changed');
    if (JSON.stringify(policy) !== JSON.stringify(settings.payload.policies?.verification)) {
      const commandId = randomUUID();
      const receipt = done(await client.submitCommand({ commandId, issuedAt: new Date().toISOString(),
        operation: 'settings.project.update', scope: { kind: 'project', projectId }, expectedRevision: settings.revision,
        payload: { ...settings.payload, policies: { ...settings.payload.policies, verification: policy } } }));
      console.log(JSON.stringify({ stage: 'registered', commandId: receipt.commandId }));
    } else console.log(JSON.stringify({ stage: 'registration_unchanged' }));
    if (yamlDocument) {
      if (readFileSync(yamlPath, 'utf8') !== yamlOriginal) throw new Error('yaml_changed_registration_saved_reapproval_pending');
      const temporary = `${yamlPath}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, yamlDocument.toString(), { encoding: 'utf8', mode: statSync(yamlPath).mode, flag: 'wx' });
        renameSync(temporary, yamlPath);
      } finally { try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    }
    const approval = await client.decideFeaturePlan({ projectId, featureId, planDigest: detail.feature.planDigest,
      expectedRevision: detail.feature.revision, decision: 'approve', reason: 'Bind Planner test targets to confirmed scoped checks', commandId: randomUUID() });
    const alreadyApproved = approval.status === 'rejected' && approval.error.details?.reason === 'approval_already_decided'
      && detail.feature.planStatus === 'approved';
    if (!alreadyApproved) done(approval);
    console.log(JSON.stringify({ stage: alreadyApproved ? 'approval_unchanged' : 'approved', commandId: approval.commandId }));
    const confirmed = await client.getProjectSettings(projectId);
    if (JSON.stringify(confirmed.payload.policies.verification.taskChecksByFeature[featureId]) !== JSON.stringify(policy.taskChecksByFeature[featureId])) throw new Error('registration_readback_mismatch');
  }
} finally { client.close(); }
