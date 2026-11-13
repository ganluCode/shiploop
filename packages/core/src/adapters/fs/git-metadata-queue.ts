import { setTimeout as delay } from 'node:timers/promises';
import { PublicError } from '../../ports/commands.js';
import type { GitPublicMetadataLock, GitPublicMetadataLockInput, GitPublicMetadataLease } from '../../ports/git-public-metadata-lock.js';
import { createGitPublicMetadataLock } from './git-public-metadata-lock.js';

/** Queue cooperative writers; the filesystem claim remains the cross-Host authority. */
export function createQueuedGitPublicMetadataLock(): GitPublicMetadataLock {
  const lock = createGitPublicMetadataLock();
  const tails = new Map<string, Promise<void>>();
  const owners = new Map<string, { operationId: string; advance(): void }>();
  return {
    ...lock,
    async releaseRecovered(input) {
      const released = await lock.releaseRecovered(input);
      const owner = owners.get(input.gitCommonDir);
      if (released && owner?.operationId === input.operationId) {
        owners.delete(input.gitCommonDir);
        owner.advance();
      }
      return released;
    },
    async acquire(input: GitPublicMetadataLockInput): Promise<GitPublicMetadataLease> {
      const timeoutMs = input.waitTimeoutMs ?? 60_000;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new TypeError('invalid Git queue timeout');
      const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(input.signal ? [input.signal] : [])]);
      signal.throwIfAborted();
      const prior = tails.get(input.gitCommonDir) ?? Promise.resolve();
      let done!: () => void;
      const released = new Promise<void>(resolve => { done = resolve; });
      const tail = prior.then(() => released);
      tails.set(input.gitCommonDir, tail);
      const advance = () => { done(); void tail.then(() => { if (tails.get(input.gitCommonDir) === tail) tails.delete(input.gitCommonDir); }); };
      try {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          void prior.then(resolve).finally(() => signal.removeEventListener('abort', abort));
          if (signal.aborted) abort();
        });
        while (true) {
          signal.throwIfAborted();
          try {
            const lease = await lock.acquire(input);
            owners.set(input.gitCommonDir, { operationId: input.operationId, advance });
            let complete = false;
            return { assertCurrent: () => lease.assertCurrent?.(), async release() {
              if (complete) return;
              await lease.release();
              if (owners.get(input.gitCommonDir)?.operationId === input.operationId) owners.delete(input.gitCommonDir);
              complete = true;
              advance();
            } };
          } catch (error) {
            if (!(error instanceof PublicError) || error.code !== 'resource_busy'
              || !['git_operation_in_progress', 'git_native_lock'].includes(String(error.details?.reason))) throw error;
            // Never remove, steal, or infer stop from a timed out claim.
            await delay(50, undefined, { signal });
          }
        }
      } catch (error) {
        advance();
        if (signal.aborted && signal.reason?.name === 'TimeoutError' && !input.signal?.aborted) {
          throw new PublicError('resource_busy', 'GitMetadataQueue.acquire', undefined, { details: { reason: 'git_metadata_queue_timeout' } });
        }
        throw error;
      }
    },
  };
}
