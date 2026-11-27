/** Compensates lost delivery wakeups. Submit persists command receipts and candidate evidence. */
export function createBatchFinalizationRuntime(options: {
  list(): readonly { projectId: string; batchId: string; recoveryCommandId?: string }[];
  submit(projectId: string, batchId: string, recoveryCommandId?: string): Promise<unknown>;
}) {
  let started = false, quiescing = false, wakePending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  function scan(): Promise<void> {
    if (active) return active;
    if (quiescing) return Promise.resolve();
    wakePending = false;
    active = Promise.resolve().then(async () => {
      for (const item of options.list()) {
        if (quiescing) break;
        try {
          if (item.recoveryCommandId === undefined) await options.submit(item.projectId, item.batchId);
          else await options.submit(item.projectId, item.batchId, item.recoveryCommandId);
        }
        catch { /* Candidate/command failures remain durable; no automatic model or Git replay. */ }
      }
    }).catch(() => { /* List failures must not become unhandled background rejections. */ }).finally(() => { active=undefined;
      if (started && !quiescing) { timer=setTimeout(()=>{void scan();},wakePending ? 0 : 30_000);timer.unref(); }
    });
    return active;
  }
  return { scan,
    start() { if(started || quiescing)return;started=true;void scan(); },
    wake() { if(!started || quiescing)return;if(timer)clearTimeout(timer);timer=undefined;
      if(active) { wakePending=true;return; } void scan(); },
    enterQuiesce() { quiescing=true;if(timer)clearTimeout(timer);return {accepted:active?1:0}; },
    async awaitQuiesce(budgetMs:number) {
      let wait:ReturnType<typeof setTimeout>|undefined;
      try { await Promise.race([active ?? Promise.resolve(),new Promise<void>(resolve=>{wait=setTimeout(resolve,budgetMs);})]); }
      finally {if(wait)clearTimeout(wait);}return {confirmed:!active,pending:active?['batch_finalization']:[]};
    },
    close() { if(active)throw new Error('batch_finalization_active');quiescing=true;if(timer)clearTimeout(timer); },
  };
}
