import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { productionExecutionReadiness } from '../../../packages/host/src/runtime/production-execution-readiness.ts';

it('aggregates local model/auth/document errors without creating runtime state',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'readiness-')));
  try{
    mkdirSync(join(root,'docs'));
    writeFileSync(join(root,'docs/shiploop-context.json'),'invalid-json');
    const probe=productionExecutionReadiness(root,{schemaVersion:1,providers:[{id:'test-provider',models:['test-model']}]});
    const input={projectId:'project-test',featureId:'feature-test',sourceRoot:root,strategies:[
      {taskId:'task-test',preferred:true,strategy:{runtime:'pi',provider:'test-provider',model:'test-model',credentialRef:'credential://pi/test-provider'}},
      {taskId:'task-test',preferred:false,strategy:{runtime:'pi',provider:'other',model:'unknown',credentialRef:'credential://pi/other'}},
    ]};
    const before=readdirSync(root);
    const issues=await probe(input);
    expect(issues.map(issue=>issue.reason)).toEqual(expect.arrayContaining(['credential_missing','fallback_model_not_registered','project_documents_invalid']));
    expect(issues.some(issue=>issue.reason==='model_not_registered')).toBe(false);
    expect(readdirSync(root)).toEqual(before);
    const content='requirements';
    const managedContext=JSON.stringify({schemaVersion:1,featureId:input.featureId,documents:[{path:'docs/prd.md',role:'prd',required:true,
      content,sizeBytes:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex')}],
      missing:[],omissions:[],mapping:null,featureMapped:true,repositoryHead:null,source:'managed-project-documents'});
    expect((await probe({...input,managedContext})).some(issue=>issue.stage==='documents')).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it('reports missing production configuration before an execution can be queued',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'readiness-empty-')));
  try{
    const issues=await productionExecutionReadiness(root)({projectId:'project-test',featureId:'feature-test',sourceRoot:root,strategies:[]});
    expect(issues).toContainEqual({stage:'runtime',reason:'production_pi_not_configured'});
  }finally{rmSync(root,{recursive:true,force:true});}
});
