import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createExecutionPreflight } from '../../../../packages/core/src/adapters/execution-preflight.ts';
import { createSqliteProjectProfileStore } from '../../../../packages/core/src/adapters/sqlite/project-profile-store.ts';
import { createExecutionPreviewService } from '../../../../packages/core/src/application/execution-preview.ts';
import { createSqlitePlanAccess } from '../../../../packages/core/src/adapters/sqlite/plan-store.ts';
import { createRepositoryInspector } from '../../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createBaselineWorkspaceReader } from '../../../../packages/core/src/adapters/fs/baseline-workspace.ts';
import { TRUSTED_PROJECT_PERMISSIONS_READER } from '../../../../packages/core/src/ports/execution-input-prepare.ts';
import { validateExecutionPreviewResultWire } from '../../../../packages/host/src/client/app-wire.ts';
import { buildExecutionPreviewView, formatExecutionPreviewView } from '../../../../packages/cli/src/app/execution.ts';
import { openBudgetFixture, BUDGET, NOW } from '../../../helpers/p03-3/budget-fixture.ts';
import { BINDING_NOW, openBindingFixture } from '../../../helpers/p03-6/input-binding-fixture.ts';

it('checks filesystem inputs for a dependent task only after its producer passes', async () => {
  const f = await openBindingFixture({ secondTask: true, secondTaskDependsOnFirst: true,
    verificationPolicy: { inputPrerequisitesByTask: { 't-2': ['produced-by-t1.ts'] } } });
  try {
    const { attempt } = f.claimTask('t-1').receipt;
    const binding = f.workspace.binding;
    const db = f.session.database;
    db.prepare(`INSERT INTO managed_workspaces (id, created_at, updated_at, project_id, feature_id,
      repository_binding_id, repository_binding_revision, repo_identity, canonical_path, git_common_dir,
      branch, base_commit, status, preparation_operation_id, owner_id, host_instance_id, execution_version, run_id, attempt_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), BINDING_NOW, BINDING_NOW, f.projectId, f.featureId, binding.id, binding.revision,
        binding.repoIdentity, f.workspace.canonicalPath, binding.gitCommonDir, 'fixture-branch', 'a'.repeat(40),
        randomUUID(), attempt.owner, attempt.hostInstanceId, attempt.executionVersion, f.runId, attempt.id);
    const preflight = createExecutionPreflight({ session: f.session,
      profileStore: createSqliteProjectProfileStore(f.session), inspect: async () => [] });
    const missing = { taskId: 't-2', stage: 'input', reason: 'input_prerequisite_missing' };
    expect(await preflight(f.projectId, [f.featureId])).not.toContainEqual(expect.objectContaining(missing));
    db.prepare("UPDATE tasks SET status='passed' WHERE id='t-1'").run();
    expect(await preflight(f.projectId, [f.featureId])).toContainEqual(expect.objectContaining({
      ...missing, inputPath: 'produced-by-t1.ts',
    }));
    writeFileSync(join(f.workspace.canonicalPath, 'produced-by-t1.ts'), 'export {};\n');
    expect(await preflight(f.projectId, [f.featureId])).not.toContainEqual(expect.objectContaining(missing));
  } finally { f.close(); }
});

it('returns all offline configuration gaps once, with zero execution or model side effects',async()=>{
  const f=await openBudgetFixture();
  try{
    let calls=0;
    const preflight=createExecutionPreflight({session:f.session,profileStore:createSqliteProjectProfileStore(f.session),
      inspect:async input=>{calls++;return [{stage:'runtime',reason:'model_not_registered',taskId:input.strategies[0].taskId},
        {stage:'authentication',reason:'credential_missing'},{stage:'tools',reason:'rg_unavailable'},
        {stage:'documents',reason:'managed_documents_changed',inputPath:'phases/p07/设计.md'}];}});
    const before=f.snapshot();
    const issues=await preflight(f.projectId,[f.featureId]);
    expect(issues.map(i=>i.reason)).toEqual(expect.arrayContaining(['profile_not_confirmed','feature_check_scope_missing',
      'task_check_policy_missing','delivery_policy_not_configured','model_not_registered','credential_missing','rg_unavailable']));
    expect(calls).toBe(1);expect(f.snapshot()).toEqual(before);
    const preview=createExecutionPreviewService({views:createSqlitePlanAccess(f.session),inspector:createRepositoryInspector(),
      workspace:createBaselineWorkspaceReader(),permissions:TRUSTED_PROJECT_PERMISSIONS_READER,preflight,nowMs:()=>NOW});
    const result=await preview.previewExecution(f.projectId,{featureIds:[f.featureId],budget:BUDGET});
    expect(result.status).toBe('blocked');
    expect(result.blocked.filter(i=>i.kind==='execution_preflight').length).toBeGreaterThanOrEqual(7);
    const parsed=validateExecutionPreviewResultWire(result);
    const text=formatExecutionPreviewView(buildExecutionPreviewView('command-test',false,parsed));
    expect(text).toContain('managed_documents_changed');
    expect(text).toContain('phases/p07/设计.md');
    expect(text).toContain('profile_not_confirmed');expect(text).toContain('credential_missing');
    expect(f.snapshot()).toEqual(before);
  }finally{f.close();}
});
