/** Test-only barrier. A participant remains inside its context until all are ready and released. */
export function createOverlapBarrier(participants: readonly string[], timeoutMs: number) {
  if (participants.length !== 2 || new Set(participants).size !== 2 || participants.some(id => !id)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('barrier_invalid');
  const allowed = new Set(participants), arrived = new Set<string>();
  let state: 'waiting' | 'released' | 'failed' = 'waiting';
  let failure: Error | undefined;
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  // A caller can arrive before it starts observing readiness.
  void ready.catch(() => {});
  const waiters: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const fail = (error: Error) => {
    if (state !== 'waiting') return;
    state = 'failed'; failure = error; clearTimeout(timer); readyReject(error);
    for (const waiter of waiters) waiter.reject(error);
    waiters.length = 0;
  };
  const timer = setTimeout(() => fail(new Error('barrier_timeout')), timeoutMs);
  return {
    async arrive(id: string): Promise<void> {
      if (state !== 'waiting') throw failure ?? new Error('barrier_closed');
      if (!allowed.has(id)) throw new Error('barrier_unknown_participant');
      if (arrived.has(id)) throw new Error('barrier_duplicate_participant');
      arrived.add(id);
      const released = new Promise<void>((resolve, reject) => waiters.push({ resolve, reject }));
      if (arrived.size === allowed.size) readyResolve();
      return released;
    },
    waitReady: () => ready,
    release() {
      if (state !== 'waiting' || arrived.size !== allowed.size) throw new Error('barrier_not_ready');
      state = 'released'; clearTimeout(timer);
      for (const waiter of waiters) waiter.resolve();
      waiters.length = 0;
    },
    dispose() { fail(new Error('barrier_disposed')); },
  };
}
