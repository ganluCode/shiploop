import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createSqliteFeatureWorkspaceCleanup } from '../../../packages/core/src/adapters/sqlite/feature-workspace-cleanup.ts';
import { createWorkspaceCleanupRuntime } from '../../../packages/core/src/application/workspace-cleanup-runtime.ts';
import { validateSettingsPayload } from '../../../packages/core/src/ports/settings-schema.ts';
import { mergeEffectiveSettings } from '../../../packages/core/src/application/effective-settings.ts';

function fixture(options:{archive?:boolean}={}) {
  const db=new Database(':memory:');
  db.exec(`CREATE TABLE features(id TEXT,project_id TEXT,status TEXT,delivery_status TEXT);
    CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,batch_id TEXT);
    CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,manual_block INTEGER,kind TEXT DEFAULT 'coding');
    CREATE TABLE attempts(id TEXT,project_id TEXT,feature_id TEXT,run_id TEXT,task_id TEXT,status TEXT,ended_at INTEGER,exit_code INTEGER,diagnostic_ref TEXT,owner_id TEXT,host_instance_id TEXT,execution_version INTEGER);
    CREATE TABLE managed_workspaces(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,revision INTEGER,run_id TEXT,attempt_id TEXT,owner_id TEXT,host_instance_id TEXT,execution_version INTEGER);
    CREATE TABLE git_pushes(project_id TEXT,run_id TEXT,boundary TEXT,status TEXT,branch TEXT,commit_sha TEXT,remote TEXT,remote_digest TEXT);
    CREATE TABLE workspace_operations(id TEXT,project_id TEXT,workspace_id TEXT,feature_id TEXT,status TEXT,kind TEXT,run_id TEXT,attempt_id TEXT,owner_id TEXT,host_instance_id TEXT,execution_version INTEGER);
    CREATE TABLE workspace_leases(id TEXT,project_id TEXT,owner_id TEXT,resource_kind TEXT,resource_key TEXT);
    CREATE TABLE feature_resource_leases(id TEXT,project_id TEXT,resource_key TEXT,state TEXT);
    CREATE TABLE attempt_notifications(attempt_id TEXT,receipt TEXT);
    CREATE TABLE sessions(id TEXT,attempt_id TEXT,status TEXT);
    CREATE TABLE git_operations(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,operation_type TEXT,run_id TEXT);
    CREATE TABLE execution_stop_operations(project_id TEXT,target_kind TEXT,target_id TEXT,status TEXT,stop_confirmed INTEGER,evidence_ref TEXT);
    CREATE TABLE integration_processes(project_id TEXT,operation_id TEXT,stopped INTEGER);
    CREATE TABLE state_events(id TEXT,created_at INTEGER,revision INTEGER,updated_at INTEGER,project_id TEXT,sequence INTEGER,event_type TEXT,aggregate_type TEXT,aggregate_id TEXT,aggregate_revision INTEGER,payload TEXT,occurred_at INTEGER,operation_id TEXT,run_id TEXT,attempt_id TEXT,execution_stage TEXT);
    INSERT INTO features VALUES('f','p','completed','succeeded');
    INSERT INTO runs VALUES('r','p','f','succeeded','batch');
    INSERT INTO tasks VALUES('t','p','f','passed',0,'coding');
    INSERT INTO attempts VALUES('a','p','f','r','t','succeeded',1000,0,'e','owner','host',1);
    INSERT INTO managed_workspaces VALUES('w','p','f','ready',1,'r','a','owner','host',1);
    INSERT INTO workspace_operations VALUES('op','p','w','f','succeeded','prepare','r','a','owner','host',1);
    INSERT INTO state_events VALUES('event',1,1,1,'p',1,'workspace.operation_updated','feature','f',1,'{}',1,'op','r','a','runtime');
    INSERT INTO attempt_notifications VALUES('a','{"disposition":"applied","resultSaved":true,"stopConfirmed":true}');
    INSERT INTO sessions VALUES('s','a','stopped');
    INSERT INTO git_pushes VALUES('p','r','feature','succeeded','feat/p01/f01','${'a'.repeat(40)}','origin','${'d'.repeat(64)}');`);
  let enabled=true, inspected=0, cleaned=0;
  const workspace={id:'w',projectId:'p',featureId:'f',revision:1,status:'ready',repositoryBindingId:'b',repositoryBindingRevision:1,
    repoIdentity:'repo',canonicalPath:'/tmp/worktree',gitCommonDir:'/tmp/source/.git',branch:'feat/p01/f01',baseCommit:'a'.repeat(40),headCommit:'a'.repeat(40)};
  let dirty=false, generated=false, remoteConfirmed=true, dependencies=false, ignoredPath:string|undefined;
  let trackedPaths:string[]=[];
  let remoteHook:undefined|(()=>void);
  const service=createSqliteFeatureWorkspaceCleanup({session:{database:db,busyRetryAttempts:1,isOpen:()=>true,transactWrite:(_op:string,fn:()=>unknown)=>db.transaction(fn)()} as any,
    policy:async()=>({enabled}), workspace:()=>workspace as any,
    inspector:async()=>({inspect:async()=>{inspected++;return {complete:true,repository:{headCommit:'a'.repeat(40)},codeDigest:'b'.repeat(64),ignoredDigest:'c'.repeat(64),
      contents:{tracked:trackedPaths.map(path=>({path})),untracked:dirty?[{path:'local.txt'}]:[],ignored:ignoredPath?[{path:ignoredPath}]:[],directories:[]},
      ...(dependencies?{excludedDependencyPaths:['node_modules']}:{}),
      ...(generated?{excludedGeneratedPaths:['release']}:{}),statusPorcelainBase64:''} as any;}}),
    confirmPush:async()=>{remoteHook?.();return remoteConfirmed;},
    ...(options.archive?{preserveOutputs:async()=>{generated=false;return {relativePath:'projects/p/release-outputs/f/commit'};}}:{}),
    publishEvidence:async()=> 'e',
    clean:async(input:any)=>{cleaned++;expect(input.identity.attemptId).toBe('a');expect(input.runId).toBe('r');return {workspace:{status:'cleaned'},operation:{status:'succeeded'}} as any;},
    nowUtcMs:()=>2000});
  return {db,service,setEnabled:(v:boolean)=>enabled=v,setDirty:()=>dirty=true,setGenerated:()=>generated=true,
    setRemote:(v:boolean)=>remoteConfirmed=v,setDependencies:()=>dependencies=true,setIgnored:(p:string)=>ignoredPath=p,
    setTracked:(paths:string[])=>trackedPaths=paths,setRemoteHook:(fn:()=>void)=>remoteHook=fn,counts:()=>({inspected,cleaned})};
}

it('checks business tasks without treating an internal planner row as unfinished coding',async()=>{
  const f=fixture();try{
    f.db.exec("INSERT INTO tasks VALUES('planner','p','f','failed',0,'planning')");
    expect((await f.service.cleanFeature('p','f')).status).toBe('cleaned');
    f.db.exec("UPDATE tasks SET status='failed' WHERE id='t'");
    expect((await f.service.cleanFeature('p','f')).reason).toBe('tasks_not_passed');
    expect(f.counts().cleaned).toBe(1);
  }finally{f.db.close();}
});

it('cleans accepted pushed worktrees containing only regenerable dependencies and outputs',async()=>{
  const f=fixture();try{
    f.setDependencies(); f.setIgnored('dist/main.js');
    expect((await f.service.cleanFeature('p','f')).status).toBe('cleaned');
    expect(f.counts().cleaned).toBe(1);
  }finally{f.db.close();}
});

it('preserves installer output outside the worktree and inspects again before cleanup',async()=>{
  const f=fixture({archive:true});try{
    f.setGenerated();
    expect((await f.service.cleanFeature('p','f')).status).toBe('cleaned');
    expect(f.counts()).toEqual({inspected:2,cleaned:1});
  }finally{f.db.close();}
});

it('requires the current remote head instead of trusting a historical push receipt',async()=>{
  const f=fixture();try{
    f.setRemote(false);
    expect((await f.service.cleanFeature('p','f')).reason).toBe('remote_push_not_current');
    expect(f.counts().cleaned).toBe(0);
  }finally{f.db.close();}
});

it('confirms the pushed commit independently of a previous Run failing before finalization',async()=>{
  const f=fixture();try{
    f.db.exec("UPDATE runs SET status='failed';UPDATE git_pushes SET status='unknown'");
    f.setRemote(false);
    expect((await f.service.cleanFeature('p','f')).reason).toBe('remote_push_not_current');
    f.setRemote(true);
    expect((await f.service.cleanFeature('p','f')).status).toBe('cleaned');
    expect(f.db.prepare('SELECT status FROM runs').get()).toEqual({status:'failed'});
    expect(f.db.prepare('SELECT status FROM git_pushes').get()).toEqual({status:'unknown'});
  }finally{f.db.close();}
});

it('distinguishes a stopped cancelled detached integration from current workspace occupancy',async()=>{
  const f=fixture();try{
    f.db.exec("INSERT INTO runs VALUES('old','p','f','cancelled','old-batch');INSERT INTO git_operations VALUES('integration','p','f','pending','integration','old')");
    expect((await f.service.cleanFeature('p','f')).reason).toBe('occupancy_active');
    f.db.exec("INSERT INTO execution_stop_operations VALUES('p','batch','old-batch','stopped',1,'stop-proof')");
    expect((await f.service.cleanFeature('p','f')).status).toBe('cleaned');
    f.db.exec("INSERT INTO integration_processes VALUES('p','integration',0)");
    expect((await f.service.cleanFeature('p','f')).reason).toBe('occupancy_active');
  }finally{f.db.close();}
});

it('rechecks new occupancy after the remote observation before cleanup',async()=>{
  const f=fixture();try{
    f.setRemoteHook(()=>f.db.exec("INSERT INTO workspace_leases VALUES('lease','p','a','workspace','path')"));
    expect((await f.service.cleanFeature('p','f')).status).toBe('retained');
    expect(f.counts().cleaned).toBe(0);
  }finally{f.db.close();}
});

it('retains unknown ignored local files even when the branch is pushed',async()=>{
  const f=fixture();try{
    f.setDependencies();f.setIgnored('.env.local');
    expect((await f.service.cleanFeature('p','f')).reason).toBe('ignored_or_directory_protected');
    expect(f.counts().cleaned).toBe(0);
  }finally{f.db.close();}
});

it('retains generated installer output after successful pushed delivery',async()=>{
  const f=fixture();try{
    f.setGenerated();
    expect((await f.service.cleanFeature('p','f')).reason).toBe('generated_content_protected');
    expect(f.counts()).toEqual({inspected:1,cleaned:0});
  }finally{f.db.close();}
});

it('only cleans successful pushed delivery with explicit policy and stopped released writers',async()=>{
  const f=fixture();try{
    f.setEnabled(false);expect((await f.service.cleanFeature('p','f')).reason).toBe('cleanup_disabled');
    expect(f.counts()).toEqual({inspected:0,cleaned:0});
    f.setEnabled(true);f.db.exec("DELETE FROM git_pushes");
    expect((await f.service.cleanFeature('p','f')).reason).toBe('push_not_confirmed');
    f.db.exec(`INSERT INTO git_pushes VALUES('p','r','feature','succeeded','feat/p01/f01','${'a'.repeat(40)}','origin','${'d'.repeat(64)}');UPDATE sessions SET status='started'`);
    expect((await f.service.cleanFeature('p','f')).reason).toBe('stop_unconfirmed');
    f.db.exec("UPDATE sessions SET status='stopped';INSERT INTO workspace_leases VALUES('other','other-project','other-attempt','workspace','other-path')");
    expect((await f.service.cleanFeature('p','f')).status).toBe('cleaned');
    expect(f.counts()).toEqual({inspected:1,cleaned:1});
  }finally{f.db.close();}
});

it('retains dirty worktrees and writes a structured cleanup reason',async()=>{
  const f=fixture();try{
    f.setDirty();expect((await f.service.cleanFeature('p','f')).reason).toBe('untracked_changes');
    expect(f.counts().cleaned).toBe(0);
    const row=f.db.prepare("SELECT payload FROM state_events WHERE event_type='workspace.cleanup_evaluated'").get() as {payload:string};
    expect(JSON.parse(row.payload)).toMatchObject({status:'retained',reason:'untracked_changes'});
  }finally{f.db.close();}
});

it('keeps the same Feature occupied and never treats a failed delivery as cleanable',async()=>{
  const f=fixture();try{
    f.db.exec("INSERT INTO workspace_leases VALUES('lease','p','a','workspace','path')");
    expect((await f.service.cleanFeature('p','f')).reason).toBe('occupancy_active');
    f.db.exec("DELETE FROM workspace_leases;UPDATE features SET status='partial'");
    expect((await f.service.cleanFeature('p','f')).reason).toBe('feature_not_delivered');
    expect(f.counts().cleaned).toBe(0);
  }finally{f.db.close();}
});

it('validates and inherits the opt-in operational policy independently of delivery policy',()=>{
  const payload={schemaVersion:2,policies:{workspaceCleanup:{enabled:true}}};
  expect(validateSettingsPayload(payload,{operation:'test'})).toEqual(payload);
  expect(()=>validateSettingsPayload({schemaVersion:2,policies:{workspaceCleanup:{enabled:'true'}}},{operation:'test'})).toThrow();
  expect(mergeEffectiveSettings({global:{scopeRevision:1,payload},project:{scopeRevision:1,payload:{schemaVersion:2,policies:{workspaceCleanup:{enabled:false}}}}})
    .policies.workspaceCleanup?.value).toEqual({enabled:false});
});

it('scans at startup, wakes after delivery, and drains before Host shutdown',async()=>{
  let release!:()=>void;let calls=0;
  const runtime=createWorkspaceCleanupRuntime({list:()=>[{projectId:'p',featureId:'f'}],clean:async()=>{calls++;await new Promise<void>(resolve=>release=resolve);}});
  runtime.start();await Promise.resolve();expect(calls).toBe(1);
  runtime.wake();expect(runtime.enterQuiesce().accepted).toBe(1);
  expect((await runtime.awaitQuiesce(1)).confirmed).toBe(false);
  expect(()=>runtime.close()).toThrow();release();
  expect((await runtime.awaitQuiesce(1000)).confirmed).toBe(true);runtime.close();
  runtime.wake();expect(calls).toBe(1);
});

it('drains explicit cleanup requests before closing and rejects new requests while quiescing',async()=>{
  let release!:()=>void;
  const runtime=createWorkspaceCleanupRuntime({list:()=>[],clean:async()=>{await new Promise<void>(resolve=>release=resolve);return {status:'cleaned'};}});
  runtime.start();await Promise.resolve();
  const pending=runtime.cleanOne('p','f',{workspaceId:'w',expectedWorkspaceRevision:1});
  expect(runtime.enterQuiesce().accepted).toBe(1);
  expect((await runtime.awaitQuiesce(1)).confirmed).toBe(false);
  await expect(runtime.cleanOne('p','f',{workspaceId:'w',expectedWorkspaceRevision:1})).rejects.toThrow();
  expect(()=>runtime.close()).toThrow();release();await pending;
  expect((await runtime.awaitQuiesce(1000)).confirmed).toBe(true);runtime.close();
});

it('cleans ignored package build output with a tracked manifest and protects the same path without one',async()=>{
  const f=fixture();try{
    f.setDependencies();f.setIgnored('packages/core/dist/index.js');
    expect((await f.service.cleanFeature('p','f')).reason).toBe('ignored_or_directory_protected');
    expect(f.counts().cleaned).toBe(0);
    f.setTracked(['packages/core/package.json']);
    expect((await f.service.cleanFeature('p','f')).status).toBe('cleaned');
    expect(f.counts().cleaned).toBe(1);
  }finally{f.db.close();}
});
