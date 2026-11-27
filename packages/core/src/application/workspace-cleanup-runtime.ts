import { StorageError } from '../ports/errors.js';

/** Durable candidate scans compensate lost finalization wakeups; only one removal runs at a time. */
export function createWorkspaceCleanupRuntime<T>(options: {
  list(): readonly { projectId: string; featureId: string }[];
  clean(projectId: string, featureId: string,target?:{workspaceId:string;expectedWorkspaceRevision:number}): Promise<T>;
  sweepPlanning?(canContinue: () => boolean): Promise<void>;
  onError?: () => void;
}) {
  let started=false, quiescing=false, closed=false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const explicit=new Set<Promise<T>>();
  const pending=()=>active!==undefined||explicit.size>0;
  function diagnose() { try { options.onError?.(); } catch { /* Auxiliary diagnostics cannot break draining. */ } }
  function wake() {
    if (!started || quiescing || closed || active) return;
    active=Promise.resolve().then(async()=>{
      if (!quiescing && !closed && options.sweepPlanning) {
        try { await options.sweepPlanning(() => !quiescing && !closed); }
        catch { diagnose(); }
      }
      for(const candidate of options.list()) {
        if(quiescing || closed) break;
        try { await options.clean(candidate.projectId,candidate.featureId); }
        catch { diagnose(); }
      }
    }).catch(diagnose).finally(()=>{
      active=undefined;
      if(started && !quiescing && !closed) { timer=setTimeout(wake,30_000);timer.unref(); }
    });
  }
  return {
    async cleanOne(projectId:string,featureId:string,target:{workspaceId:string;expectedWorkspaceRevision:number}){
      if(!started||quiescing||closed)throw new StorageError('conflict','WorkspaceCleanup.execute','workspace_cleanup_quiescing');
      const work=options.clean(projectId,featureId,target);explicit.add(work);
      try{return await work;}finally{explicit.delete(work);}
    },
    start() { if(closed) throw new Error('workspace_cleanup_closed');if(started)return;started=true;wake(); },
    wake() { if(timer) clearTimeout(timer);timer=undefined;wake(); },
    enterQuiesce() { quiescing=true;if(timer) clearTimeout(timer);timer=undefined;return {accepted:pending()?1:0}; },
    async awaitQuiesce(budgetMs:number) {
      if(!pending()) return {confirmed:true,pending:[]};
      let timeout:ReturnType<typeof setTimeout>|undefined;
      try { await Promise.race([Promise.allSettled([...(active?[active]:[]),...explicit]),new Promise<void>(resolve=>{timeout=setTimeout(resolve,budgetMs);})]); }
      finally { if(timeout) clearTimeout(timeout); }
      return {confirmed:!pending(),pending:pending()?['workspace_cleanup']:[]};
    },
    close() {
      if(pending()) throw new StorageError('conflict','WorkspaceCleanup.close','workspace_cleanup_active');
      closed=true;if(timer) clearTimeout(timer);timer=undefined;
    },
  };
}
