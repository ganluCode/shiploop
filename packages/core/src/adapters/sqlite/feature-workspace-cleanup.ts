import { createHash, randomUUID } from 'node:crypto';
import type { SqliteStorageSession } from './session.js';
import { readCurrentWorkspaceWriter } from './workspace-writer.js';
import type { ManagedWorkspaceRecord, WorkspaceOperationCommit } from '../../ports/workspace.js';
import type { WorkspaceInspector } from '../../ports/workspace-inspector.js';
import type { WorkspaceCleanerInput } from '../../ports/workspace-cleaner.js';
import { decideWorkspaceCleanup } from '../../application/workspace-cleanup-policy.js';
import { transactSqliteConsistentRead } from './state-store.js';
import { parseStoredSettingsPayload } from '../../ports/settings-schema.js';
import { WorkspaceInspectionError } from '../../ports/workspace-inspector.js';
import { computeFinalizationOperationId } from '../../ports/finalization-completion.js';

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
  nowUtcMs?:()=>number;
  onError?:(error:unknown)=>void;
}) {
  const db=options.session.database, now=options.nowUtcMs??Date.now;
  function record(projectId:string,featureId:string,runId:string|null,status:string,reason:string) {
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
      if(db.prepare("SELECT id FROM tasks WHERE project_id=? AND feature_id=? AND (status<>'passed' OR manual_block<>0) LIMIT 1").get(projectId,featureId)) return {reason:'tasks_not_passed'} as const;
      const push=db.prepare(`SELECT p.run_id,p.branch,p.commit_sha FROM git_pushes p JOIN runs r ON r.id=p.run_id AND r.project_id=p.project_id
        WHERE r.project_id=? AND r.feature_id=? AND r.status='succeeded' AND p.boundary='feature' AND p.status='succeeded' AND p.branch=?
        ORDER BY r.rowid DESC LIMIT 1`).get(projectId,featureId,workspace.branch) as {run_id:string;branch:string;commit_sha:string}|undefined;
      if(!push) return {reason:'push_not_confirmed'} as const;
      const stop=db.prepare(`SELECT 1 FROM attempt_notifications WHERE attempt_id=? AND json_extract(receipt,'$.disposition')='applied'
        AND json_extract(receipt,'$.resultSaved')=1 AND json_extract(receipt,'$.stopConfirmed')=1 LIMIT 1`).get(writer.attempt_id);
      if(!stop||db.prepare("SELECT id FROM sessions WHERE attempt_id=? AND status<>'stopped' LIMIT 1").get(writer.attempt_id)) return {reason:'stop_unconfirmed'} as const;
      if(db.prepare(`SELECT a.id FROM attempts a WHERE a.project_id=? AND a.feature_id=? AND a.status IN ('preparing','executing','verifying')
        UNION ALL SELECT l.id FROM workspace_leases l JOIN attempts a ON a.id=l.owner_id WHERE a.project_id=? AND a.feature_id=?
        UNION ALL SELECT id FROM workspace_operations WHERE project_id=? AND feature_id=? AND status='pending'
        UNION ALL SELECT id FROM git_operations WHERE project_id=? AND feature_id=? AND status IN ('pending','unknown')
        UNION ALL SELECT id FROM feature_resource_leases WHERE project_id=? AND state<>'released'
          AND resource_key IN (?,?) LIMIT 1`).get(projectId,featureId,projectId,featureId,projectId,featureId,projectId,featureId,
          projectId,`project:${projectId}:worktree:${featureId}`,`project:${projectId}:feature:${featureId}`)) return {reason:'occupancy_active'} as const;
      return {workspace,writer,attempt:{...a,diagnostic_ref:a.diagnostic_ref},push};
    });
  }
  async function cleanFeature(projectId:string,featureId:string) {
    let runId:string|null=null;
    const retain=(reason:string)=>record(projectId,featureId,runId,'retained',reason);
    try {
      if((await options.policy(projectId))?.enabled!==true) return retain('cleanup_disabled');
      const current=facts(projectId,featureId);
      if('reason' in current) return retain(current.reason ?? 'cleanup_facts_missing');
      const {workspace,writer,attempt,push}=current;runId=push.run_id;
      const baseline={repositoryBindingId:workspace.repositoryBindingId,repositoryBindingRevision:workspace.repositoryBindingRevision,
        repoIdentity:workspace.repoIdentity,canonicalPath:workspace.canonicalPath,gitCommonDir:workspace.gitCommonDir,
        branch:workspace.branch,baseCommit:workspace.baseCommit};
      const inspection=await (await options.inspector(projectId)).inspect(baseline);
      if(!inspection.complete||inspection.repository.headCommit!==push.commit_sha) return retain('pushed_head_changed');
      const dirty=Buffer.from(inspection.statusPorcelainBase64,'base64').toString('utf8');
      if(dirty.split('\0').some(entry=>entry && !entry.startsWith('?? ') && !entry.startsWith('!! '))) return retain('tracked_changes');
      if(inspection.contents.untracked.length) return retain('untracked_changes');
      if(inspection.excludedDependencyPaths?.length) return retain('dependency_content_protected');
      const untrackedDirectory=inspection.contents.directories.some(directory=>
        !inspection.contents.tracked.some(entry=>entry.path.startsWith(`${directory}/`)));
      if(inspection.contents.ignored.length||untrackedDirectory) return retain('ignored_or_directory_protected');
      const expected={headCommit:inspection.repository.headCommit,codeDigest:inspection.codeDigest,ignoredDigest:inspection.ignoredDigest};
      const digest=createHash('sha256').update(JSON.stringify([workspace.id,workspace.revision,runId,expected])).digest('hex');
      const operationId=computeFinalizationOperationId(`workspace-cleanup:${digest}`);
      const evidenceRef=await options.publishEvidence(projectId,operationId,{schemaVersion:1,kind:'feature-workspace-cleanup',
        workspaceId:workspace.id,workspaceRevision:workspace.revision,runId,expected,stopEvidenceRef:attempt.diagnostic_ref,
        push:{branch:push.branch,commit:push.commit_sha},authorization:'policies.workspaceCleanup.enabled'});
      const after=facts(projectId,featureId);
      if('reason' in after) return retain(after.reason ?? 'cleanup_facts_missing');
      if(JSON.stringify(after)!==JSON.stringify(current)||(await options.policy(projectId))?.enabled!==true) return retain('cleanup_facts_changed');
      const at=now(),evidence=[{ref:evidenceRef,observedAtUtcMs:at,expiresAtUtcMs:at+120_000}];
      const decision=decideWorkspaceCleanup({nowUtcMs:at,
        inspection:{verified:true,scanComplete:true,evidence},execution:{runtimeOutcome:'completed',acceptance:'passed',manualReview:'none',evidence},
        stop:{state:'confirmed',evidence},occupancy:{activeLeases:0,processActive:false,quarantined:false,evidence},
        delivery:{artifactsPolicy:'save_required',artifactsSaved:true,commitCapability:'assembled',commitStatus:'succeeded',requiredDeliveriesComplete:true,evidence},
        contents:{trackedChanges:0,untrackedChanges:0,ignored:[],evidence},authorization:{autoCleanup:true,grantedBy:'project-policy',evidence}});
      const done=await options.clean({identity:{projectId,attemptId:writer.attempt_id,owner:writer.owner_id,hostInstanceId:writer.host_instance_id,executionVersion:writer.execution_version},
        runId:writer.run_id,taskId:attempt.task_id,workspaceId:workspace.id,operationId,expectedWorkspaceRevision:workspace.revision,decision,expected,evidenceRefs:[attempt.diagnostic_ref,evidenceRef]});
      return record(projectId,featureId,runId,done.workspace.status==='cleaned'?'cleaned':'retained',done.workspace.status==='cleaned'?'cleanup_succeeded':'cleanup_refused');
    }catch(error) {
      try { options.onError?.(error); } catch { /* Diagnostics never grant or revoke cleanup authority. */ }
      if(error instanceof WorkspaceInspectionError) return retain(`inspection_${error.reason}`);
      const reason=(error as {details?:{reason?:unknown}}|null)?.details?.reason;
      return retain(typeof reason==='string' && /^[a-z_]{1,128}$/.test(reason)?reason:'cleanup_failed_or_unknown');
    }
  }
  let afterId='';
  return {
    cleanFeature,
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
