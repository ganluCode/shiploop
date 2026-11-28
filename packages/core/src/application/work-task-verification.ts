import type { AttemptRecord } from '../ports/attempt-store.js';
import { StorageError } from '../ports/errors.js';

/** One in-flight consumer per Attempt. Persistent checks remain authoritative. */
export function createWorkTaskVerificationConsumer(deps: {
  read(projectId: string, attemptId: string): AttemptRecord;
  execute(attempt: AttemptRecord): Promise<void>;
}) {
  const pending = new Map<string, Promise<void>>();
  return {
    execute(projectId: string, attemptId: string): Promise<void> {
      const key = JSON.stringify([projectId, attemptId]);
      const existing = pending.get(key);
      if (existing) return existing;
      const work = Promise.resolve().then(async () => {
        const attempt = deps.read(projectId, attemptId);
        if (attempt.projectId !== projectId || attempt.id !== attemptId) {
          throw new StorageError('ownership', 'WorkTaskVerification.execute', 'Attempt scope mismatch');
        }
        if (attempt.status !== 'verifying') return;
        await deps.execute(attempt);
      }).finally(() => pending.delete(key));
      pending.set(key, work);
      return work;
    },
    async close() { await Promise.allSettled([...pending.values()]); },
  };
}
