import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createSqliteAtomicCommandStore } from '../../../packages/core/src/adapters/sqlite/atomic-commands.ts';
import { createArtifactVerifier } from '../../../packages/core/src/application/artifact-verify.ts';
import {
  createPlanningCandidateDecisionPort,
} from '../../../packages/core/src/application/planning-candidate-decision.ts';
import { createCommandService } from '../../../packages/core/src/application/command-service.ts';
import type { CommandReceipt } from '../../../packages/core/src/ports/commands.ts';
import { openPlanningSubmitFixture, SUBMIT_NOW } from '../../helpers/planning/p05-1-candidate-submit-fixture.ts';
import type { PlanningSubmitFixture } from '../../helpers/planning/p05-1-candidate-submit-fixture.ts';
import { validatePlanningDecisionResultWire } from '../../../packages/host/src/client/app-wire.ts';
import { createExecutionPreflight } from '../../../packages/core/src/adapters/execution-preflight.ts';
import { createSqliteProjectProfileStore } from '../../../packages/core/src/adapters/sqlite/project-profile-store.ts';

let fixture: PlanningSubmitFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

function completed(value: CommandReceipt): CommandReceipt & { status: 'completed'; result: Record<string, unknown> } {
  if (value.status !== 'completed') throw new Error(`expected completed: ${JSON.stringify(value)}`);
  return value as CommandReceipt & { status: 'completed'; result: Record<string, unknown> };
}

function terminalizePlanningRun(f: PlanningSubmitFixture): void {
  f.session.transactWrite('f008.fixture.terminalize', () => {
    f.session.database.prepare("UPDATE attempts SET status = 'succeeded', ended_at = ? WHERE id = ?").run(SUBMIT_NOW, f.attemptId);
    f.session.database.prepare("UPDATE runs SET status = 'succeeded', ended_at = ? WHERE id = ?").run(SUBMIT_NOW, f.runId);
    f.session.database.prepare("UPDATE execution_batches SET status = 'succeeded' WHERE id = (SELECT batch_id FROM runs WHERE id = ?)").run(f.runId);
  });
}

function candidateWithHistory(f: PlanningSubmitFixture): string {
  return f.candidateBody({
    plan: {
      schemaVersion: 1,
      feature: { title: '规划后的交付计划', description: null, labels: [], sourceRefs: [] },
      tasks: [
        { id: 't-1', title: '既有草稿编码任务', languages: ['typescript'], acceptance: { criteria: ['草稿可规划'] }, dependsOn: [] },
        { id: 'p-1', title: '实现候选提交', languages: ['typescript', 'sql'], acceptance: { criteria: ['候选可提交并通过校验'] }, dependsOn: [] },
        { id: 'p-2', title: '回归候选重放', acceptance: { criteria: ['重放不重复发布'] }, dependsOn: ['p-1'] },
      ],
    },
    taskVerification: ['t-1', 'p-1', 'p-2'].map(taskId => ({ taskId,
      checkRefs: ['unit-core'], moduleRefs: ['core'], impactScope: ['packages/core'] })),
  });
}

async function decide(f: PlanningSubmitFixture, candidateDigest: string, decision: 'approve' | 'reject', commandId = randomUUID()): Promise<CommandReceipt> {
  const atomicStore = createSqliteAtomicCommandStore(f.session, { nowUtcMs: () => SUBMIT_NOW });
  const verifier = createArtifactVerifier({ artifacts: f.artifacts, files: f.files, limits: { maxReadBytes: 16_000_000 } });
  const commands = createCommandService({
    atomicStore,
    planningCandidateDecision: createPlanningCandidateDecisionPort({ atomicStore, verifier }),
    nowUtcMs: () => SUBMIT_NOW,
  });
  return commands.submit(f.binding.principal, {
    schemaVersion: 5,
    commandId,
    issuedAt: new Date(SUBMIT_NOW).toISOString(),
    operation: 'planning.candidate.decide',
    scope: { kind: 'project', projectId: f.projectId },
    expectedRevision: 1,
    payload: {
      candidateId: f.candidateId,
      candidateDigest,
      decision,
      reason: decision === 'reject' ? '需要重新规划' : null,
    },
  });
}

describe('P05-1 / F-008 候选批准与拒绝', () => {
  it('registers new tests and reused checks atomically with approval before execution', async () => {
    const f = fixture = await openPlanningSubmitFixture();
    const atomic = createSqliteAtomicCommandStore(f.session);
    atomic.transact('test.confirmRunner', tx => {
      const settings = tx.getProjectSettingsOrNull(f.projectId)!;
      const verification = settings.payload.policies!.verification!;
      tx.updateProjectSettings(f.projectId, { expectedRevision: settings.revision, payload: { ...settings.payload,
        policies: { ...settings.payload.policies, verification: { ...verification,
          checkDefinitions: verification.checkDefinitions!.map(check => ({ ...check,
            argv: ['/trusted/node', '/trusted/scoped-check.js', check.checkKey, 'test/existing.test.ts'] })),
        } },
      } });
    });
    const candidate = JSON.stringify({ ...JSON.parse(candidateWithHistory(f)), taskVerification: [
      { taskId: 't-1', checkRefs: ['unit-core'], intent: { kind: 'reuse' } },
      { taskId: 'p-1', checkRefs: ['unit-core'], intent: { kind: 'reuse' } },
      { taskId: 'p-2', intent: { kind: 'new_test', targets: ['test/future.test.ts'], criteria: ['Confirms the new behavior'] } },
    ] });
    const published = completed(await f.bridge.invoke(f.request({ candidate })) as CommandReceipt);
    terminalizePlanningRun(f);
    const commandId = randomUUID();
    const approval = completed(await decide(f, published.result.candidateDigest as string, 'approve', commandId));
    const mapping = approval.result.taskIdMapping as Record<string, string>;
    const verifier = createArtifactVerifier({ artifacts: f.artifacts, files: f.files, limits: { maxReadBytes: 16_000_000 } });
    const preflight = createExecutionPreflight({ session: f.session, profileStore: createSqliteProjectProfileStore(f.session),
      inspect: async () => [], readInput: async (projectId, id) => (await verifier.readVerifiedContent(projectId, id)).content });
    const checks = async () => (await preflight(f.projectId, [f.featureId])).filter(issue => issue.stage === 'verification');
    expect(await checks()).toEqual([]);
    expect(await preflight(f.projectId, [f.featureId])).not.toContainEqual(expect.objectContaining({ stage: 'approval', reason: 'check_policy_changed' }));
    const policy = atomic.transact('test.readPolicy', tx => tx.getProjectSettingsOrNull(f.projectId)!.payload.policies!.verification!);
    expect(policy.taskChecksByFeature![f.featureId]![mapping['p-2']!]).toHaveLength(1);
    expect(await decide(f, published.result.candidateDigest as string, 'approve', commandId)).toEqual({ ...approval, replayed: true });
    expect(atomic.transact('test.readPolicyAgain', tx => tx.getProjectSettingsOrNull(f.projectId)!.payload.policies!.verification!)).toEqual(policy);
  });
  it('rejects unregistrable tests before changing the Feature or project configuration', async () => {
    const f = fixture = await openPlanningSubmitFixture();
    const candidate = JSON.stringify({ ...JSON.parse(candidateWithHistory(f)), taskVerification: [
      { taskId: 't-1', checkRefs: ['unit-core'], intent: { kind: 'reuse' } },
      { taskId: 'p-1', checkRefs: ['unit-core'], intent: { kind: 'reuse' } },
      { taskId: 'p-2', intent: { kind: 'new_test', targets: ['test/future.test.ts'], criteria: ['works'] } },
    ] });
    const published = completed(await f.bridge.invoke(f.request({ candidate })) as CommandReceipt);
    terminalizePlanningRun(f);
    const atomic = createSqliteAtomicCommandStore(f.session);
    atomic.transact('test.removeConfirmedRunnerAfterPublication', tx => {
      const settings = tx.getProjectSettingsOrNull(f.projectId)!;
      const verification = settings.payload.policies!.verification!;
      tx.updateProjectSettings(f.projectId, { expectedRevision: settings.revision, payload: { ...settings.payload,
        policies: { ...settings.payload.policies, verification: { ...verification,
          checkDefinitions: verification.checkDefinitions!.map(check => ({ ...check, argv: ['node', 'other.js'] })),
        } },
      } });
    });
    const before = f.session.database.prepare('SELECT revision,payload FROM project_settings WHERE project_id=?').get(f.projectId);
    expect(await decide(f, published.result.candidateDigest as string, 'approve')).toMatchObject({ status: 'rejected',
      error: { details: { reason: 'planning_test_runner_not_configured' } } });
    expect(f.session.database.prepare('SELECT revision,payload FROM project_settings WHERE project_id=?').get(f.projectId)).toEqual(before);
    expect(f.session.database.prepare('SELECT revision FROM features WHERE id=?').get(f.featureId)).toEqual({ revision: 1 });
  });
  it('scopes colliding candidate Task IDs without changing the reviewed candidate or foreign Tasks', async () => {
    const f = fixture = await openPlanningSubmitFixture();
    const db = f.session.database;
    db.prepare(`INSERT INTO features (id,project_id,phase_id,created_at,updated_at,title)
      SELECT 'foreign-feature',project_id,phase_id,created_at,updated_at,'Foreign' FROM features WHERE id=?`).run(f.featureId);
    db.prepare(`INSERT INTO tasks (id,project_id,feature_id,created_at,updated_at,title,acceptance,execution_config,config_source)
      SELECT 'p-1',project_id,'foreign-feature',created_at,updated_at,'Foreign task',acceptance,execution_config,config_source
      FROM tasks WHERE id='t-1'`).run();
    const published = completed(await f.bridge.invoke(f.request({ candidate: candidateWithHistory(f) })) as CommandReceipt);
    terminalizePlanningRun(f);
    const before = db.prepare("SELECT * FROM tasks WHERE id='p-1'").get();
    const receipt = completed(await decide(f, published.result.candidateDigest as string, 'approve'));
    const mapping = receipt.result.taskIdMapping as Record<string, string>;
    expect(() => validatePlanningDecisionResultWire(receipt.result, { candidateId: f.candidateId,
      candidateDigest: published.result.candidateDigest as string, decision: 'approve' })).not.toThrow();
    expect(() => validatePlanningDecisionResultWire({ ...receipt.result, taskIdMapping: { 'p-1': 'foreign' } },
      { candidateId: f.candidateId, candidateDigest: published.result.candidateDigest as string, decision: 'approve' })).toThrow();
    expect(mapping['p-1']).not.toBe('p-1');
    expect(mapping['t-1']).toBe('t-1');
    expect(db.prepare("SELECT * FROM tasks WHERE id='p-1'").get()).toEqual(before);
    expect(db.prepare('SELECT task_id,depends_on_id FROM task_dependencies WHERE feature_id=?').all(f.featureId))
      .toEqual([{ task_id: mapping['p-2'], depends_on_id: mapping['p-1'] }]);
    expect(receipt.result.verification).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: mapping['p-1'] })]));
    expect(receipt.result.candidateDigest).toBe(published.result.candidateDigest);
    expect(f.planningContext()).toMatchObject({ status: 'applied', candidate_digest: published.result.candidateDigest });
    const feature = db.prepare('SELECT plan_digest FROM features WHERE id=?').get(f.featureId) as { plan_digest: string };
    expect(receipt.result.approval).toMatchObject({ subjectDigest: feature.plan_digest });
  });
  it('[case:candidate-reject-preserves-history] 拒绝保留候选摘要与规划事实，不导入 coding Task', async () => {
    const f = fixture = await openPlanningSubmitFixture();
    const published = completed(await f.bridge.invoke(f.request()) as CommandReceipt);
    terminalizePlanningRun(f);
    const beforeTaskCount = Number((f.session.database.prepare('SELECT COUNT(*) AS n FROM tasks WHERE feature_id = ? AND kind = \'coding\'').get(f.featureId) as { n: number }).n);
    const receipt = completed(await decide(f, published.result.candidateDigest as string, 'reject'));
    expect(receipt.result).toMatchObject({ decision: 'reject', candidateId: f.candidateId, applied: false });
    expect(f.planningContext()).toMatchObject({ status: 'rejected', decision: 'rejected', decision_reason: '需要重新规划' });
    expect((f.session.database.prepare('SELECT COUNT(*) AS n FROM tasks WHERE feature_id = ? AND kind = \'coding\'').get(f.featureId) as { n: number }).n).toBe(beforeTaskCount);
    expect(f.session.database.prepare('SELECT plan_status FROM features WHERE id = ?').get(f.featureId)).toEqual({ plan_status: 'draft' });
    expect(f.session.database.prepare('SELECT status FROM runs WHERE id = ?').get(f.runId)).toEqual({ status: 'succeeded' });
  });

  it('[case:candidate-approve-applies-atomically] 批准一次性应用 Task/依赖/策略并保留 planning Task', async () => {
    const f = fixture = await openPlanningSubmitFixture();
    const published = completed(await f.bridge.invoke(f.request({ candidate: candidateWithHistory(f) })) as CommandReceipt);
    terminalizePlanningRun(f);
    const receipt = completed(await decide(f, published.result.candidateDigest as string, 'approve'));
    expect(receipt.result).toMatchObject({ decision: 'approve', candidateId: f.candidateId });
    const savedSettings = f.session.database.prepare('SELECT payload FROM project_settings WHERE project_id=?')
      .get(f.projectId) as { payload: string };
    const savedPolicy = JSON.parse(savedSettings.payload).policies.verification;
    for (const taskId of ['t-1', 'p-1', 'p-2']) {
      expect(savedPolicy.taskChecksByFeature[f.featureId][taskId]).toEqual(['unit-core']);
    }
    expect(f.planningContext()).toMatchObject({ status: 'applied', decision: 'approved', applied_revision: 2 });
    expect(f.session.database.prepare("SELECT id, languages FROM tasks WHERE id IN ('t-1', 'p-1') ORDER BY id").all())
      .toEqual([{ id: 'p-1', languages: '["sql","typescript"]' }, { id: 't-1', languages: '["typescript"]' }]);
    expect(f.session.database.prepare('SELECT plan_status, revision FROM features WHERE id = ?').get(f.featureId)).toEqual({ plan_status: 'approved', revision: 2 });
    expect(f.session.database.prepare('SELECT id FROM tasks WHERE feature_id = ? AND kind = \'planning\'').get(f.featureId)).toBeTruthy();
    expect(f.session.database.prepare('SELECT id FROM tasks WHERE feature_id = ? AND kind = \'coding\' ORDER BY id').all(f.featureId)).toEqual([{ id: 'p-1' }, { id: 'p-2' }, { id: 't-1' }]);
    expect(f.session.database.prepare('SELECT task_id, depends_on_id FROM task_dependencies WHERE feature_id = ?').all(f.featureId)).toEqual([{ task_id: 'p-2', depends_on_id: 'p-1' }]);
    expect(f.session.database.prepare('SELECT status, decision_actor FROM approvals WHERE subject_id = ? ORDER BY created_at DESC LIMIT 1').get(f.featureId)).toMatchObject({ status: 'approved', decision_actor: f.binding.principal.principalId });
  });

  it('[case:candidate-command-replay] 相同 commandId 的批准命令只返回原回执', async () => {
    const f = fixture = await openPlanningSubmitFixture();
    const published = completed(await f.bridge.invoke(f.request({ candidate: candidateWithHistory(f) })) as CommandReceipt);
    terminalizePlanningRun(f);
    const commandId = randomUUID();
    const input = {
      schemaVersion: 5, commandId, issuedAt: new Date(SUBMIT_NOW).toISOString(),
      operation: 'planning.candidate.decide', scope: { kind: 'project' as const, projectId: f.projectId }, expectedRevision: 1,
      payload: { candidateId: f.candidateId, candidateDigest: published.result.candidateDigest as string, decision: 'approve' as const, reason: null },
    };
    const atomicStore = createSqliteAtomicCommandStore(f.session, { nowUtcMs: () => SUBMIT_NOW });
    const verifier = createArtifactVerifier({ artifacts: f.artifacts, files: f.files, limits: { maxReadBytes: 16_000_000 } });
    const commands = createCommandService({ atomicStore, planningCandidateDecision: createPlanningCandidateDecisionPort({ atomicStore, verifier }), nowUtcMs: () => SUBMIT_NOW });
    const first = await commands.submit(f.binding.principal, input);
    const replay = await commands.submit(f.binding.principal, input);
    expect(replay).toEqual({ ...first, replayed: true });
    expect(f.session.database.prepare('SELECT COUNT(*) AS n FROM tasks WHERE feature_id = ? AND kind = \'coding\'').get(f.featureId)).toEqual({ n: 3 });
  });
});
