import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { initGitRepo, commitAll, git } from '../../helpers/git-repo.ts';
import { createPlanningWorkspaceCleanup } from '../../../packages/core/src/adapters/sqlite/planning-workspace-cleanup.ts';
import { createRepositoryInspector } from '../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
const diagnostics=vi.hoisted(()=>[] as unknown[]);
vi.mock('../../../packages/core/src/application/execution-debug.ts',async original=>({
  ...await original<typeof import('../../../packages/core/src/application/execution-debug.ts')>(),
  debugEvent:(_name:string,value:unknown)=>diagnostics.push(value),
}));

for(const mode of ['success','dirty','ignored','active','unknown-session','failed','baseline-drift','held','stopping','named-branch','missing-candidate','foreign-lease','foreign-worktree','unknown-command','new-planner'] as const) {
  it(`safely cleans real detached Planner worktrees: ${mode}`,async()=>{
    diagnostics.length=0;
    const box=createTempSandbox('planning-cleanup-');
    const root=realpathSync(box.path), repo=join(root,'repo'), featureId='feature',projectId='11111111-1111-4111-8111-111111111111';
    const path=join(root,'projects',projectId,'planning',featureId);
    const db=new Database(':memory:');
    try {
      initGitRepo(repo);writeFileSync(join(repo,'source.txt'),'source');
      writeFileSync(join(repo,'.gitignore'),'cache/\n');const head=commitAll(repo,'baseline');
      mkdirSync(join(root,'projects',projectId,'planning'),{recursive:true});
      git(['worktree','add','--detach',path,head],repo);
      const inspector=createRepositoryInspector();const observed=await inspector.inspect(repo);
      const binding={id:'binding',projectId,canonicalPath:repo,repoIdentity:observed.repoIdentity,gitCommonDir:observed.gitCommonDir};
      db.exec(`CREATE TABLE planning_contexts(id TEXT,project_id TEXT,feature_id TEXT,run_id TEXT,candidate_artifact_id TEXT,candidate_content_hash TEXT,status TEXT,created_at INTEGER);
        CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,purpose TEXT,status TEXT,created_at INTEGER);
        CREATE TABLE artifacts(id TEXT,project_id TEXT,status TEXT,content_hash TEXT);
        CREATE TABLE attempts(id TEXT,project_id TEXT,feature_id TEXT,run_id TEXT,status TEXT,number INTEGER,input_snapshot TEXT);
        CREATE TABLE sessions(id TEXT,project_id TEXT,attempt_id TEXT,status TEXT,stopped_at INTEGER);
        CREATE TABLE workspace_leases(project_id TEXT,owner_id TEXT);
        CREATE TABLE command_receipts(id TEXT,created_at INTEGER,revision INTEGER,updated_at INTEGER,
          principal_id TEXT,command_id TEXT,scope_kind TEXT,project_id TEXT,operation TEXT,request_digest TEXT,status TEXT,
          operation_id TEXT,receipt_version INTEGER,batch_id TEXT,run_id TEXT,planning_task_id TEXT,candidate_id TEXT,backup_id TEXT,
          result_json TEXT,result_ref TEXT,error_code TEXT,error_message TEXT,error_details TEXT,issued_at INTEGER,completed_at INTEGER);
        CREATE TABLE feature_resource_leases(id TEXT,created_at INTEGER,project_id TEXT,revision INTEGER,updated_at INTEGER,
          resource_key TEXT,resource_kind TEXT,access_mode TEXT,lease_mode TEXT,owner_id TEXT,owner_version INTEGER,
          acquired_at INTEGER,lease_until INTEGER,state TEXT,waiting_reason TEXT,released_at INTEGER);
        CREATE TABLE state_events(id TEXT,created_at INTEGER,revision INTEGER,updated_at INTEGER,project_id TEXT,sequence INTEGER,
          event_type TEXT,aggregate_type TEXT,aggregate_id TEXT,aggregate_revision INTEGER,payload TEXT,occurred_at INTEGER,execution_stage TEXT);
        INSERT INTO planning_contexts VALUES('context','${projectId}','feature','run','artifact','hash','candidate_published',1);
        INSERT INTO runs VALUES('run','${projectId}','feature','plan','succeeded',1);
        INSERT INTO artifacts VALUES('artifact','${projectId}','ready','hash');
        INSERT INTO sessions VALUES('session','${projectId}','attempt','stopped',2);`);
      db.prepare("INSERT INTO attempts VALUES('attempt',?,'feature','run','succeeded',1,?)").run(projectId,JSON.stringify({codeBaseline:{
        headCommit:mode==='baseline-drift'?'a'.repeat(40):head,repositoryBindingId:'binding',repoIdentity:observed.repoIdentity}}));
      if(mode==='dirty')writeFileSync(join(path,'source.txt'),'changed');
      if(mode==='ignored'){mkdirSync(join(path,'cache'));writeFileSync(join(path,'cache/valuable'),'preserve');}
      if(mode==='active')db.exec("UPDATE runs SET status='running'");
      if(mode==='unknown-session')db.exec("UPDATE sessions SET status='ended',stopped_at=NULL");
      if(mode==='failed')db.exec("UPDATE runs SET status='failed'");
      if(mode==='held')db.prepare("INSERT INTO workspace_leases VALUES(?,'attempt')").run(projectId);
      if(mode==='named-branch')git(['switch','-c','keep-branch'],path);
      if(mode==='missing-candidate')db.exec("UPDATE artifacts SET status='failed'");
      if(mode==='foreign-lease')db.prepare("INSERT INTO feature_resource_leases VALUES('foreign',1,?,1,1,?,'planning_exclusive','exclusive','lease','other',1,1,999999,'held',NULL,NULL)").run(projectId,`project:${projectId}:planning`);
      if(mode==='foreign-worktree')db.prepare("INSERT INTO feature_resource_leases VALUES('foreign',1,?,1,1,?,'worktree_write_exclusive','exclusive','lease','other',1,1,999999,'held',NULL,NULL)").run(projectId,`project:${projectId}:worktree:${featureId}`);
      const session={database:db,isOpen:()=>true,transactWrite:(_op:string,fn:()=>unknown)=>db.transaction(fn)()};
      const release=vi.fn(async()=>{});
      const realProcesses=createCommandProcessAdapter();
      const processes=mode==='unknown-command'?{...realProcesses,start:async(...args:Parameters<typeof realProcesses.start>)=>{
        const handle=await realProcesses.start(...args);
        return {...handle,result:handle.result.then(result=>({...result,stop:{confirmed:false,detail:'test unknown'}})),stopped:Promise.resolve({confirmed:false,detail:'test unknown'})};
      }}:realProcesses;
      const service=createPlanningWorkspaceCleanup({session:session as never,dataRoot:root,
        processes,lock:{acquire:async()=>{
          if(mode==='new-planner')db.exec("UPDATE runs SET status='running'");
          return {release};
        },releaseRecovered:async()=>false},
        binding:async()=>binding as never,inspector:()=>inspector,nowUtcMs:()=>1000,canContinue:()=>mode!=='stopping'});
      const sourceBefore=git(['status','--porcelain'],repo),headBefore=git(['rev-parse','HEAD'],repo);
      await service.sweep();
      expect(existsSync(path),JSON.stringify(diagnostics)).toBe(mode!=='success');
      expect(git(['status','--porcelain'],repo)).toBe(sourceBefore);
      expect(git(['rev-parse','HEAD'],repo)).toBe(headBefore);
      expect(db.prepare('SELECT COUNT(*) n FROM artifacts').get()).toEqual({n:1});
      expect(db.prepare('SELECT COUNT(*) n FROM planning_contexts').get()).toEqual({n:1});
      if(mode==='unknown-command'){
        expect(release).not.toHaveBeenCalled();
        expect(db.prepare("SELECT COUNT(*) n FROM feature_resource_leases WHERE state='quarantined'").get()).toEqual({n:2});
      }
      if(mode==='success'){
        expect(git(['worktree','list','--porcelain'],repo)).not.toContain(path);
        await service.sweep();
        expect(db.prepare("SELECT COUNT(*) n FROM feature_resource_leases WHERE state<>'released'").get()).toEqual({n:0});
      }
    }finally{db.close();box.cleanup();}
  },60000);
}
