import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createSqliteFeatureWorkspaceCleanup } from '../../../packages/core/src/adapters/sqlite/feature-workspace-cleanup.ts';
import { createWorkspaceCleanupRuntime } from '../../../packages/core/src/application/workspace-cleanup-runtime.ts';
import { validateSettingsPayload } from '../../../packages/core/src/ports/settings-schema.ts';
import { mergeEffectiveSettings } from '../../../packages/core/src/application/effective-settings.ts';

function fixture() {
  const db=new Database(':memory:');
  db.exec(`CREATE TABLE features(id TEXT,project_id TEXT,status TEXT,delivery_status TEXT);
    CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,status TEXT);
    CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,manual_block INTEGER);
    CREATE TABLE attempts(id TEXT,project_id TEXT,feature_id TEXT,run_id TEXT,task_id TEXT,status TEXT,ended_at INTEGER,exit_code INTEGER,diagnostic_ref TEXT,owner_id TEXT,host_instance_id TEXT,execution_version INTEGER);
    CREATE TABLE managed_workspaces(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,revision INTEGER,run_id TEXT,attempt_id TEXT,owner_id TEXT,host_instance_id TEXT,execution_version INTEGER);
    CREATE TABLE git_pushes(project_id TEXT,run_id TEXT,boundary TEXT,status TEXT,branch TEXT,commit_sha TEXT);
    CREATE TABLE workspace_operations(id TEXT,project_id TEXT,workspace_id TEXT,feature_id TEXT,status TEXT,kind TEXT,run_id TEXT,attempt_id TEXT,owner_id TEXT,host_instance_id TEXT,execution_version INTEGER);
    CREATE TABLE workspace_leases(id TEXT,project_id TEXT,owner_id TEXT,resource_kind TEXT,resource_key TEXT);
    CREATE TABLE feature_resource_leases(id TEXT,project_id TEXT,resource_key TEXT,state TEXT);
    CREATE TABLE attempt_notifications(attempt_id TEXT,receipt TEXT);
    CREATE TABLE sessions(id TEXT,attempt_id TEXT,status TEXT);
    CREATE TABLE git_operations(id TEXT,project_id TEXT,feature_id TEXT,status TEXT);
    CREATE TABLE state_events(id TEXT,created_at INTEGER,revision INTEGER,updated_at INTEGER,project_id TEXT,sequence INTEGER,event_type TEXT,aggregate_type TEXT,aggregate_id TEXT,aggregate_revision INTEGER,payload TEXT,occurred_at INTEGER,operation_id TEXT,run_id TEXT,attempt_id TEXT,execution_stage TEXT);
    INSERT INTO features VALUES('f','p','completed','succeeded');
    INSERT INTO runs VALUES('r','p','f','succeeded');
    INSERT INTO tasks VALUES('t','p','f','passed',0);
    INSERT INTO attempts VALUES('a','p','f','r','t','succeeded',1000,0,'e','owner','host',1);
    INSERT INTO managed_workspaces VALUES('w','p','f','ready',1,'r','a','owner','host',1);
    INSERT INTO workspace_operations VALUES('op','p','w','f','succeeded','prepare','r','a','owner','host',1);
    INSERT INTO state_events VALUES('event',1,1,1,'p',1,'workspace.operation_updated','feature','f',1,'{}',1,'op','r','a','runtime');
    INSERT INTO attempt_notifications VALUES('a','{"disposition":"applied","resultSaved":true,"stopConfirmed":true}');
    INSERT INTO sessions VALUES('s','a','stopped');
    INSERT INTO git_pushes VALUES('p','r','feature','succeeded','feat/p01/f01','${'a'.repeat(40)}');`);
  let enabled=true, inspected=0, cleaned=0;
  const workspace={id:'w',projectId:'p',featureId:'f',revision:1,status:'ready',repositoryBindingId:'b',repositoryBindingRevision:1,
    repoIdentity:'repo',canonicalPath:'/tmp/worktree',gitCommonDir:'/tmp/source/.git',branch:'feat/p01/f01',baseCommit:'a'.repeat(40),headCommit:'a'.repeat(40)};
  let dirty=false;
  const service=createSqliteFeatureWorkspaceCleanup({session:{database:db,busyRetryAttempts:1,isOpen:()=>true,transactWrite:(_op:string,fn:()=>unknown)=>db.transaction(fn)()} as any,
    policy:async()=>({enabled}), workspace:()=>workspace as any,
    inspector:async()=>({inspect:async()=>{inspected++;return {complete:true,repository:{headCommit:'a'.repeat(40)},codeDigest:'b'.repeat(64),ignoredDigest:'c'.repeat(64),
      contents:{tracked:[],untracked:dirty?[{path:'local.txt'}]:[],ignored:[],directories:[]},statusPorcelainBase64:''} as any;}}),
    publishEvidence:async()=> 'e',
    clean:async(input:any)=>{cleaned++;expect(input.identity.attemptId).toBe('a');expect(input.runId).toBe('r');return {workspace:{status:'cleaned'},operation:{status:'succeeded'}} as any;},
    nowUtcMs:()=>2000});
  return {db,service,setEnabled:(v:boolean)=>enabled=v,setDirty:()=>dirty=true,counts:()=>({inspected,cleaned})};
}

it('only cleans successful pushed delivery with explicit policy and stopped released writers',async()=>{
  const f=fixture();try{
    f.setEnabled(false);expect((await f.service.cleanFeature('p','f')).reason).toBe('cleanup_disabled');
    expect(f.counts()).toEqual({inspected:0,cleaned:0});
    f.setEnabled(true);f.db.exec("UPDATE git_pushes SET status='unknown'");
    expect((await f.service.cleanFeature('p','f')).reason).toBe('push_not_confirmed');
    f.db.exec("UPDATE git_pushes SET status='succeeded';UPDATE sessions SET status='started'");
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
