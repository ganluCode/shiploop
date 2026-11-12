import { expect, it } from 'vitest';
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

it('returns all offline configuration gaps once, with zero execution or model side effects',async()=>{
  const f=await openBudgetFixture();
  try{
    let calls=0;
    const preflight=createExecutionPreflight({session:f.session,profileStore:createSqliteProjectProfileStore(f.session),
      inspect:async input=>{calls++;return [{stage:'runtime',reason:'model_not_registered',taskId:input.strategies[0].taskId},
        {stage:'authentication',reason:'credential_missing'},{stage:'tools',reason:'rg_unavailable'}];}});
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
    expect(text).toContain('profile_not_confirmed');expect(text).toContain('credential_missing');
    expect(f.snapshot()).toEqual(before);
  }finally{f.close();}
});
