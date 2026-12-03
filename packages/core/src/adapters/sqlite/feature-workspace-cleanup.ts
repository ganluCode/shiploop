import { randomUUID } from 'node:crypto';
import type { SqliteStorageSession } from './session.js';
import { readCurrentWorkspaceWriter } from './workspace-writer.js';
import type { ManagedWorkspaceRecord, WorkspaceOperationCommit } from '../../ports/workspace.js';
import type { WorkspaceInspector } from '../../ports/workspace-inspector.js';
import type { WorkspaceCleanerInput } from '../../ports/workspace-cleaner.js';
import { decideWorkspaceCleanup } from '../../application/workspace-cleanup-policy.js';
import { transactSqliteConsistentRead } from './state-store.js';
import { parseStoredSettingsPayload } from '../../ports/settings-schema.js';
import { WorkspaceInspectionError } from '../../ports/workspace-inspector.js';
import { debugEvent } from '../../application/execution-debug.js';
import { isRegenerableWorkspacePath } from '../../ports/workspace-generated-content.js';
import type { WorkspaceBaseline } from '../../ports/workspace.js';

export interface WorkspaceCleanupPush {run_id:string;branch:string;commit_sha:string;remote:string;remote_digest:string}

/** Cleanup is operational policy, independent of approved coding/delivery digests. */
export function readWorkspaceCleanupPolicy(session:SqliteStorageSession,projectId:string) {
  const read=(table:'global_settings'|'project_settings')=>{
    const row=session.database.prepare(`SELECT payload FROM ${table} WHERE ${table==='global_settings'?'id=?':'project_id=?'}`)
      .get(table==='global_settings'?'global':projectId) as {payload:string}|undefined;
    return row?parseStoredSettingsPayload(row.payload,{operation:'WorkspaceCleanup.policy'}).policies?.workspaceCleanup:undefined;
  };
  const project=read('project_settings');
  return project && Object.keys(project).length ? project : read('global_settings');
}

/** Connects completed Feature delivery to the existing fenced, non-forcing cleaner. */
export function createSqliteFeatureWorkspaceCleanup(options: {
  session: SqliteStorageSession;
  policy(projectId:string):Promise<{enabled?:boolean}|undefined>;
  workspace(projectId:string,featureId:string):ManagedWorkspaceRecord|null;
  inspector(projectId:string):Promise<WorkspaceInspector>;
  publishEvidence(projectId:string,operationId:string,evidence:Readonly<Record<string,unknown>>):Promise<string>;
  clean(input:WorkspaceCleanerInput):Promise<WorkspaceOperationCommit>;
  journal?:{read(operationId:string):WorkspaceCleanerInput|undefined;save(input:WorkspaceCleanerInput):void};
  confirmPush?(projectId:string,baseline:WorkspaceBaseline,push:WorkspaceCleanupPush,assertCurrent:()=>void):Promise<boolean>;
  preserveOutputs?(projectId:string,featureId:string,baseline:WorkspaceBaseline,headCommit:string,assertCurrent:()=>void):Promise<{relativePath:string}|null>;
  nowUtcMs?:()=>number;
  onError?:(error:unknown)=>void;
}) {
  const db=options.session.database, now=options.nowUtcMs??Date.now;
  const active=new Map<string,Promise<{status:string;reason:string}>>();
  function record(projectId:string,featureId:string,runId:string|null,status:string,reason:string) {
    debugEvent('cleanup.evaluated',{projectId,featureId,...(runId?{runId}:{}),status,reason});
    options.session.transactWrite('WorkspaceCleanup.diagnostic',()=>{
      const payload=JSON.stringify({schemaVersion:1,status,reason});
      const prior=db.prepare("SELECT payload FROM state_events WHERE project_id=? AND aggregate_id=? AND event_type='workspace.cleanup_evaluated' ORDER BY sequence DESC LIMIT 1")
        .get(projectId,featureId) as {payload:string}|undefined;
      if(prior?.payload===payload) return;
      const at=now();
      db.prepare(`INSERT INTO state_events(id,created_at,revision,updated_at,project_id,sequence,event_type,aggregate_type,
        aggregate_id,aggregate_revision,payload,occurred_at,run_id,execution_stage)
        VALUES(?,?,1,?,?,(SELECT coalesce(max(sequence),0)+1 FROM state_events),'workspace.cleanup_evaluated','feature',?,1,?,?,?,'cleanup')`)
        .run(randomUUID(),at,at,projectId,featureId,payload,at,runId);
    });
    return {status,reason};
  }
  function facts(projectId:string,featureId:string) {
    return transactSqliteConsistentRead(options.session,'WorkspaceCleanup.read',()=>{
      const workspace=options.workspace(projectId,featureId);
      if(!workspace || workspace.status==='cleaned') return {reason:'workspace_absent_or_cleaned'} as const;
      const feature=db.prepare('SELECT status,delivery_status FROM features WHERE project_id=? AND id=?').get(projectId,featureId) as {status:string;delivery_status:string}|undefined;
      if(feature?.status!=='completed'||feature.delivery_status!=='succeeded') return {reason:'feature_not_delivered'} as const;
      if(!['ready','retained'].includes(workspace.status)) return {reason:'workspace_not_cleanable'} as const;
      const writer=readCurrentWorkspaceWriter(options.session,projectId,workspace.id);
      if(!writer) return {reason:'writer_missing'} as const;
      const a=db.prepare('SELECT task_id,status,ended_at,exit_code,diagnostic_ref FROM attempts WHERE project_id=? AND id=?')
        .get(projectId,writer.attempt_id) as {task_id:string;status:string;ended_at:number|null;exit_code:number|null;diagnostic_ref:string|null}|undefined;
      if(a?.status!=='succeeded'||a.ended_at===null||a.exit_code!==0||!a.diagnostic_ref) return {reason:'execution_not_succeeded'} as const;
      if(db.prepare("SELECT id FROM tasks WHERE project_id=? AND feature_id=? AND kind='coding' AND (status<>'passed' OR manual_block<>0) LIMIT 1").get(projectId,featureId)) return {reason:'tasks_not_passed'} as const;
      const push=db.prepare(`SELECT p.run_id,p.branch,p.commit_sha,p.remote,p.remote_digest FROM git_pushes p JOIN runs r ON r.id=p.run_id AND r.project_id=p.project_id
        WHERE r.project_id=? AND r.feature_id=? AND p.boundary='feature' AND p.status IN ('succeeded','unknown','pending') AND p.branch=?
        ORDER BY r.rowid DESC LIMIT 1`).get(projectId,featureId,workspace.branch) as WorkspaceCleanupPush|undefined;
      if(!push) return {reason:'push_not_confirmed'} as const;
      const stop=db.prepare(`SELECT 1 FROM attempt_notifications WHERE attempt_id=? AND json_extract(receipt,'$.disposition')='applied'
        AND json_extract(receipt,'$.resultSaved')=1 AND json_extract(receipt,'$.stopConfirmed')=1 LIMIT 1`).get(writer.attempt_id);
      if(!stop||db.prepare("SELECT id FROM sessions WHERE attempt_id=? AND status<>'stopped' LIMIT 1").get(writer.attempt_id)) return {reason:'stop_unconfirmed'} as const;
      if(db.prepare(`SELECT a.id FROM attempts a WHERE a.project_id=? AND a.feature_id=? AND a.status IN ('preparing','executing','verifying')
        UNION ALL SELECT l.id FROM workspace_leases l JOIN attempts a ON a.id=l.owner_id WHERE a.project_id=? AND a.feature_id=?
        UNION ALL SELECT id FROM workspace_operations WHERE project_id=? AND feature_id=? AND status='pending'
        UNION ALL SELECT g.id FROM git_operations g LEFT JOIN runs r ON r.project_id=g.project_id AND r.id=g.run_id
          WHERE g.project_id=? AND g.feature_id=? AND g.status IN ('pending','unknown')
          AND NOT coalesce((g.operation_type='integration' AND r.status='cancelled'
            AND EXISTS(SELECT 1 FROM execution_stop_operations s WHERE s.project_id=r.project_id
              AND ((s.target_kind='run' AND s.target_id=r.id) OR (s.target_kind='batch' AND s.target_id=r.batch_id))
              AND s.status='stopped' AND s.stop_confirmed=1 AND s.evidence_ref IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM integration_processes ip WHERE ip.project_id=g.project_id AND ip.operation_id=g.id AND ip.stopped=0)),0)
        UNION ALL SELECT id FROM feature_resource_leases WHERE project_id=? AND state<>'released'
          AND resource_key IN (?,?) LIMIT 1`).get(projectId,featureId,projectId,featureId,projectId,featureId,projectId,featureId,
          projectId,`project:${projectId}:worktree:${featureId}`,`project:${projectId}:feature:${featureId}`)) return {reason:'occupancy_active'} as const;
      return {workspace,writer,attempt:{...a,diagnostic_ref:a.diagnostic_ref},push};
    });
  }
  async function performCleanup(projectId:string,featureId:string,target?:{workspaceId:string;expectedWorkspaceRevision:number}) {
    let runId:string|null=null;
    const retain=(reason:string)=>record(projectId,featureId,runId,'retained',reason);
    try {
      if((await options.policy(projectId))?.enabled!==true) return retain('cleanup_disabled');
      const existing=options.workspace(projectId,featureId);
      if(target&&(!existing||existing.id!==target.workspaceId))return retain('workspace_identity_changed');
      if(existing?.status==='cleaned')return {status:'already_cleaned',reason:'workspace_already_cleaned'};
      const pending=existing?db.prepare("SELECT id FROM workspace_operations WHERE project_id=? AND workspace_id=? AND kind='cleanup' AND status='pending' ORDER BY rowid DESC LIMIT 1").get(projectId,existing.id) as {id:string}|undefined:undefined;
      if(pending){
        const input=options.journal?.read(pending.id);
        if(input&&input.identity.projectId===projectId&&input.workspaceId===existing!.id
          &&(!target||input.expectedWorkspaceRevision===target.expectedWorkspaceRevision)){
          const done=await options.clean(input);
          return record(projectId,featureId,input.runId,done.workspace.status==='cleaned'?'cleaned':'retained',
            done.workspace.status==='cleaned'?'cleanup_succeeded':'cleanup_refused');
        }
      }
      if(target&&existing!.revision!==target.expectedWorkspaceRevision)return retain('stale_workspace_revision');
      const current=facts(projectId,featureId);
      if('reason' in current) return retain(current.reason ?? 'cleanup_facts_missing');
      const {workspace,writer,attempt,push}=current;runId=push.run_id;
      const baseline={repositoryBindingId:workspace.repositoryBindingId,repositoryBindingRevision:workspace.repositoryBindingRevision,
        repoIdentity:workspace.repoIdentity,canonicalPath:workspace.canonicalPath,gitCommonDir:workspace.gitCommonDir,
        branch:workspace.branch,baseCommit:workspace.baseCommit};
      const assertCurrent=()=>{
        const check=facts(projectId,featureId);
        if('reason' in check||JSON.stringify(check)!==JSON.stringify(current))throw new Error('cleanup_facts_changed');
      };
      let inspection=await (await options.inspector(projectId)).inspect(baseline);
      if(!inspection.complete||inspection.repository.headCommit!==push.commit_sha) return retain('pushed_head_changed');
      const dirty=Buffer.from(inspection.statusPorcelainBase64,'base64').toString('utf8');
      if(dirty.split('\0').some(entry=>entry && !entry.startsWith('?? ') && !entry.startsWith('!! '))) return retain('tracked_changes');
      if(inspection.contents.untracked.length) return retain('untracked_changes');
      if(!options.confirmPush||!await options.confirmPush(projectId,baseline,push,assertCurrent))return retain('remote_push_not_current');
      assertCurrent();
      if((await options.policy(projectId))?.enabled!==true)return retain('cleanup_disabled');
      let preservedOutput:{relativePath:string}|null=null;
      if(inspection.excludedGeneratedPaths?.includes('release')){
        if(!options.preserveOutputs)return retain('generated_content_protected');
        preservedOutput=await options.preserveOutputs(projectId,featureId,baseline,push.commit_sha,assertCurrent);
        inspection=await (await options.inspector(projectId)).inspect(baseline);
        if(!inspection.complete||inspection.repository.headCommit!==push.commit_sha)return retain('pushed_head_changed');
        if(inspection.contents.untracked.length||Buffer.from(inspection.statusPorcelainBase64,'base64').toString('utf8')!==dirty)return retain('cleanup_facts_changed');
      }
      const trackedPaths=new Set(inspection.contents.tracked.map(entry=>entry.path));
      if(inspection.excludedGeneratedPaths?.some(path=>!isRegenerableWorkspacePath(path,trackedPaths)))return retain('generated_content_protected');
      const occupiedPaths=[...inspection.contents.tracked,...inspection.contents.untracked,...inspection.contents.ignored].map(entry=>entry.path)
        .concat(inspection.excludedDependencyPaths??[],inspection.excludedGeneratedPaths??[]);
      // A complete scan accounts for every file; an empty tree has no bytes or excluded contents to preserve.
      const untrackedDirectory=inspection.contents.directories.some(directory=>
        !isRegenerableWorkspacePath(directory,trackedPaths)&&!inspection.contents.tracked.some(entry=>entry.path.startsWith(`${directory}/`))
        &&occupiedPaths.some(path=>path.startsWith(`${directory}/`)));
      if(inspection.contents.ignored.some(entry=>!isRegenerableWorkspacePath(entry.path,trackedPaths))||untrackedDirectory) return retain('ignored_or_directory_protected');
      const expected={headCommit:inspection.repository.headCommit,codeDigest:inspection.codeDigest,ignoredDigest:inspection.ignoredDigest};
      const operationId=randomUUID();
      const evidenceRef=await options.publishEvidence(projectId,operationId,{schemaVersion:1,kind:'feature-workspace-cleanup',
        workspaceId:workspace.id,workspaceRevision:workspace.revision,runId,expected,stopEvidenceRef:attempt.diagnostic_ref,
        push:{branch:push.branch,commit:push.commit_sha,remoteDigest:push.remote_digest},preservedOutput,
        regenerablePaths:[...(inspection.excludedDependencyPaths??[]),...(inspection.excludedGeneratedPaths??[])],authorization:'policies.workspaceCleanup.enabled'});
      const after=facts(projectId,featureId);
      if('reason' in after) return retain(after.reason ?? 'cleanup_facts_missing');
      if(JSON.stringify(after)!==JSON.stringify(current)||(await options.policy(projectId))?.enabled!==true) return retain('cleanup_facts_changed');
      const at=now(),evidence=[{ref:evidenceRef,observedAtUtcMs:at,expiresAtUtcMs:at+120_000}];
      const decision=decideWorkspaceCleanup({nowUtcMs:at,
        inspection:{verified:true,scanComplete:true,evidence},execution:{runtimeOutcome:'completed',acceptance:'passed',manualReview:'none',evidence},
        stop:{state:'confirmed',evidence},occupancy:{activeLeases:0,processActive:false,quarantined:false,evidence},
        delivery:{artifactsPolicy:'save_required',artifactsSaved:true,commitCapability:'assembled',commitStatus:'succeeded',requiredDeliveriesComplete:true,evidence},
        contents:{trackedChanges:0,untrackedChanges:0,ignored:[{classification:'regenerable_confirmed',
          count:inspection.contents.ignored.length+(inspection.excludedDependencyPaths?.length??0)+(inspection.excludedGeneratedPaths?.length??0)}],evidence},
        authorization:{autoCleanup:true,grantedBy:'project-policy',evidence}});
      const input:WorkspaceCleanerInput={identity:{projectId,attemptId:writer.attempt_id,owner:writer.owner_id,hostInstanceId:writer.host_instance_id,executionVersion:writer.execution_version},
        runId:writer.run_id,taskId:attempt.task_id,workspaceId:workspace.id,operationId,expectedWorkspaceRevision:workspace.revision,decision,expected,evidenceRefs:[attempt.diagnostic_ref,evidenceRef]};
      options.journal?.save(input);
      const done=await options.clean(input);
      return record(projectId,featureId,runId,done.workspace.status==='cleaned'?'cleaned':'retained',done.workspace.status==='cleaned'?'cleanup_succeeded':'cleanup_refused');
    }catch(error) {
      try { options.onError?.(error); } catch { /* Diagnostics never grant or revoke cleanup authority. */ }
      if(error instanceof WorkspaceInspectionError) return retain(`inspection_${error.reason}`);
      const reason=(error as {details?:{reason?:unknown}}|null)?.details?.reason;
      return retain(typeof reason==='string' && /^[a-z_]{1,128}$/.test(reason)?reason:
        error instanceof Error&&/^[a-z_]{1,128}$/.test(error.message)?error.message:'cleanup_failed_or_unknown');
    }
  }
  let afterId='';
  return {
    cleanFeature(projectId:string,featureId:string,target?:{workspaceId:string;expectedWorkspaceRevision:number}){
      const key=`${projectId}:${featureId}`;
      const prior=active.get(key);
      const work=prior?prior.then(()=>performCleanup(projectId,featureId,target)):performCleanup(projectId,featureId,target);
      active.set(key,work);
      return work.finally(()=>{if(active.get(key)===work)active.delete(key);});
    },
    list:()=>{
      const query=db.prepare(`SELECT w.id,w.project_id projectId,w.feature_id featureId FROM managed_workspaces w JOIN features f ON f.id=w.feature_id AND f.project_id=w.project_id
        WHERE f.status='completed' AND f.delivery_status='succeeded' AND w.status IN ('ready','retained') AND w.id>? ORDER BY w.id LIMIT 32`);
      let rows=query.all(afterId) as {id:string;projectId:string;featureId:string}[];
      if(!rows.length && afterId) rows=query.all('') as typeof rows;
      afterId=rows.at(-1)?.id ?? '';
      return rows;
    },
  };
}
