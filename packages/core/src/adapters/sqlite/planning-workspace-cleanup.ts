import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { SqliteStorageSession } from './session.js';
import type { RepositoryBindingRecord } from '../../ports/state-store.js';
import type { RepositoryInspector } from '../../ports/repository-inspector.js';
import type { CommandProcessPort, CommandProcessIdentity } from '../../ports/command-process.js';
import type { GitPublicMetadataLock } from '../../ports/git-public-metadata-lock.js';
import { createSqliteFeatureResourceAccess } from './feature-resources.js';
import { normalizeFeatureResourceSet } from '../../ports/feature-resources.js';
import { debugEvent } from '../../application/execution-debug.js';
import { validateStableId } from '../../ports/validation.js';
import { createCompletedReceipt } from '../../ports/commands.js';
import { createResultRef } from '../../ports/command-receipts.js';
import { createSqliteCommandReceiptAccess } from './command-receipts.js';
import { matchesPlanningBaselineIdentity } from '../fs/repository-identity.js';

/** Successful, stopped Planner snapshots only; failed/unknown work remains intact. */
export function createPlanningWorkspaceCleanup(options: {
  session: SqliteStorageSession; dataRoot: string; processes: CommandProcessPort; lock: GitPublicMetadataLock;
  binding(projectId: string): Promise<RepositoryBindingRecord>;
  inspector(binding: RepositoryBindingRecord): RepositoryInspector;
  nowUtcMs(): number;
  canContinue?(): boolean;
}) {
  const { session } = options, db = session.database;
  const resources = createSqliteFeatureResourceAccess(session, { nowUtcMs: options.nowUtcMs });
  const receipts = createSqliteCommandReceiptAccess(session, { nowUtcMs: options.nowUtcMs });
  function eligible(projectId: string, featureId: string) {
    const last = db.prepare(`SELECT c.id,c.candidate_artifact_id,c.candidate_content_hash,c.status,r.status run_status
      FROM planning_contexts c JOIN runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE c.project_id=? AND c.feature_id=? ORDER BY c.created_at DESC,c.rowid DESC LIMIT 1`).get(projectId,featureId) as any;
    if (!last || last.run_status !== 'succeeded' || !['candidate_published','applied','rejected'].includes(last.status)) return false;
    if (!db.prepare("SELECT id FROM artifacts WHERE project_id=? AND id=? AND status='ready' AND content_hash=?")
      .get(projectId,last.candidate_artifact_id,last.candidate_content_hash)) return false;
    if (db.prepare(`SELECT 1 FROM runs WHERE project_id=? AND feature_id=? AND purpose='plan'
      AND status NOT IN ('succeeded','failed','cancelled') LIMIT 1`).get(projectId,featureId)) return false;
    if (db.prepare(`SELECT 1 FROM attempts a JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
      WHERE a.project_id=? AND a.feature_id=? AND r.purpose='plan' AND (
        a.status IN ('preparing','executing','verifying') OR EXISTS (SELECT 1 FROM workspace_leases l WHERE l.project_id=a.project_id AND l.owner_id=a.id)
        OR (a.status<>'succeeded' AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.project_id=a.project_id AND s.attempt_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM command_receipts c WHERE c.project_id=a.project_id
            AND c.principal_id='core-planning-preparation-finished' AND c.command_id=a.id
            AND json_extract(c.result_json,'$.stopped')=1))
        OR EXISTS (SELECT 1 FROM sessions s WHERE s.project_id=a.project_id AND s.attempt_id=a.id AND (s.status<>'stopped' OR s.stopped_at IS NULL))) LIMIT 1`)
      .get(projectId,featureId)) return false;
    return true;
  }
  return { async sweep() {
    const rows = db.prepare(`SELECT DISTINCT c.project_id,c.feature_id FROM planning_contexts c JOIN runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE r.status='succeeded' AND c.status IN ('candidate_published','applied','rejected') ORDER BY c.project_id,c.feature_id`).all() as {project_id:string;feature_id:string}[];
    for (const row of rows) {
      if(options.canContinue?.()===false) break;
      const projectId=row.project_id, featureId=row.feature_id;
      validateStableId(projectId,{operation:'PlanningCleanup'},'projectId');
      validateStableId(featureId,{operation:'PlanningCleanup'},'featureId');
      if (!eligible(projectId,featureId)) continue;
      const path=join(options.dataRoot,'projects',projectId,'planning',featureId);
      const stat=await lstat(path).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(!stat) continue;
      if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(path)!==path) continue;
      const owner={ownerId:`planning-cleanup-${randomUUID()}`,ownerVersion:1};
      const resourceSet=normalizeFeatureResourceSet({projectId,resources:[
        {kind:'planning_exclusive',key:'planning'},
        {kind:'worktree_write_exclusive',key:`worktree:${featureId}`},
      ]});
      const operationId=randomUUID(); let held=false, stopped=true;
      const fence=()=>{
        if(!eligible(projectId,featureId))throw new Error('planning_cleanup_facts_changed');
        if(held){
          const leases=session.transactWrite('PlanningCleanup.fence',()=>resources.listOwnerInTransaction(projectId,owner));
          if(!leases.some(lease=>lease.state==='held'&&lease.leaseUntilUtcMs>options.nowUtcMs()))throw new Error('planning_cleanup_ownership_changed');
        }
      };
      const checkpoint=(kind:string,identity:CommandProcessIdentity)=>session.transactWrite('PlanningCleanup.checkpoint',()=>{
        const time=new Date(options.nowUtcMs()).toISOString();
        const result={operationId,featureId,owner,kind,identity};
        receipts.saveReceiptInTransaction(createCompletedReceipt({principalId:`core-planning-cleanup-${kind}`,
          commandId:identity.launchId,operation:'planning.start',scope:{kind:'project',projectId},
          requestDigest:createHash('sha256').update(JSON.stringify(result)).digest('hex'),issuedAt:time,completedAt:time,
          resultRef:createResultRef(randomBytes(32)),result}));
      });
      try {
        session.transactWrite('PlanningCleanup.acquire',()=>{
          fence(); resources.acquireInTransaction({resourceSet,owner,leaseUntilUtcMs:options.nowUtcMs()+300000});
        }); held=true;
        const binding=await options.binding(projectId);
        const inspected=await options.inspector(binding).inspect(path);
        if(inspected.repoIdentity!==binding.repoIdentity||inspected.gitCommonDir!==binding.gitCommonDir||inspected.hasUncommittedChanges)throw new Error('planning_cleanup_workspace_changed');
        const frozen=db.prepare(`SELECT a.input_snapshot FROM attempts a JOIN runs r ON r.project_id=a.project_id AND r.id=a.run_id
          WHERE a.project_id=? AND a.feature_id=? AND r.purpose='plan' AND r.status='succeeded'
          ORDER BY r.created_at DESC,r.rowid DESC,a.number DESC LIMIT 1`).get(projectId,featureId) as {input_snapshot:string}|undefined;
        const baseline=frozen&&JSON.parse(frozen.input_snapshot).codeBaseline;
        if(!baseline||baseline.headCommit!==inspected.headCommit||baseline.repositoryBindingId!==binding.id
          ||!matchesPlanningBaselineIdentity(options.dataRoot,binding,baseline.repoIdentity))throw new Error('planning_cleanup_baseline_changed');
        const lease=await options.lock.acquire({repoIdentity:binding.repoIdentity,workspacePath:binding.canonicalPath,gitCommonDir:binding.gitCommonDir!,operationId});
        try {
          fence(); lease.assertCurrent?.();
          const current=await lstat(path);
          if(current.ino!==stat.ino||current.dev!==stat.dev)throw new Error('planning_cleanup_directory_changed');
          async function git(cwd:string,args:string[]) {
          stopped=false;
          const handle=await options.processes.start({cwd,
            argv:['/usr/bin/git','--no-optional-locks','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],
            environment:{GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},
            timeoutMs:30000,maxInputBytes:65536,maxOutputBytes:65536},async identity=>{
              checkpoint('started',identity); fence(); lease.assertCurrent?.(); return {launchId:identity.launchId};
            });
          const output:Buffer[]=[];
          try { for await(const event of handle.output) { if(event.stream==='stdout')output.push(Buffer.from(event.bytes)); } } catch { await handle.cancel(); }
          const result=await handle.result;
          /* A naturally completed command has already exited; requiring a
           * second /bin/ps census here incorrectly turns every successful
           * cleanup into stop_unconfirmed in restricted macOS environments.
           * Stop confirmation remains mandatory for cancellation, timeout,
           * supervisor loss, or any other non-natural termination. */
          const completed = result.exitCode === 0 && result.signal === null
            && result.reason === null && result.droppedOutputBytes === 0;
          stopped = completed || (result.stop.confirmed && (await handle.stopped).confirmed);
          if(stopped)checkpoint('stopped',handle.identity);
          if(!stopped||!completed)throw new Error('planning_cleanup_git_refused');
          return Buffer.concat(output).toString('utf8');
          }
          if((await git(path,['status','--porcelain=v1','--untracked-files=all','--ignored'])).trim())throw new Error('planning_cleanup_workspace_not_empty');
          const listing=await git(binding.canonicalPath,['worktree','list','--porcelain','-z']);
          const blocks=listing.split('\0\0');
          if(!blocks.some(block=>block.split('\0').includes(`worktree ${path}`)&&block.split('\0').includes('detached')
            &&block.split('\0').includes(`HEAD ${baseline.headCommit}`)))throw new Error('planning_cleanup_not_detached');
          await git(binding.canonicalPath,['worktree','remove',path]);
          if(await lstat(path).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;}))throw new Error('planning_cleanup_directory_remains');
          debugEvent('cleanup.planning_removed',{projectId,featureId,operationId});
        } finally { if(stopped)await lease.release(); }
      } catch(error) {
        debugEvent('cleanup.planning_retained',{projectId,featureId,reason:error instanceof Error?error.message:'cleanup_failed'});
      } finally {
        if(held)session.transactWrite('PlanningCleanup.release',()=>{
          if(stopped)resources.releaseOwnerAfterStopInTransaction(projectId,owner);
          else resources.quarantineOwnerInTransaction(projectId,owner,'integration_stop_unconfirmed');
        });
      }
    }
  } };
}
