import { randomUUID } from 'node:crypto';
import { realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBaselineFixture } from '../../helpers/p02-3/index.ts';
import { deriveObservedRepoIdentity } from '../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createQueuedGitPublicMetadataLock } from '../../../packages/core/src/adapters/fs/git-metadata-queue.ts';
import { createGitPublicMetadataLock } from '../../../packages/core/src/adapters/fs/git-public-metadata-lock.ts';

describe('production Git metadata queue', () => {
  it('advances the local queue after exact-owner recovered release', async () => {
    const box = createBaselineFixture();
    const lock = createQueuedGitPublicMetadataLock();
    const gitCommonDir = realpathSync(join(box.repos.withHead, '.git'));
    const input = { gitCommonDir, workspacePath: box.repos.withHead,
      repoIdentity: deriveObservedRepoIdentity(gitCommonDir), operationId: randomUUID() };
    try {
      await lock.acquire(input);
      const next = lock.acquire({ ...input, operationId: randomUUID(), waitTimeoutMs: 300 });
      expect(await lock.inspectRecovered?.(input)).toBe(true);
      expect(await lock.releaseRecovered(input)).toBe(true);
      const lease = await next;
      await lease.release();
    } finally { box.dispose(); }
  });
  it('times out against a different owner without reclaiming its filesystem claim',async()=>{
    const box=createBaselineFixture();
    const gitCommonDir=realpathSync(join(box.repos.withHead,'.git'));
    const input={gitCommonDir,workspacePath:box.repos.withHead,repoIdentity:deriveObservedRepoIdentity(gitCommonDir),operationId:randomUUID()};
    try {
      const first=await createGitPublicMetadataLock().acquire(input);
      try {
        await expect(createQueuedGitPublicMetadataLock().acquire({...input,operationId:randomUUID(),waitTimeoutMs:30})).rejects.toMatchObject({ details: { reason: 'git_metadata_queue_timeout' } });
        first.assertCurrent?.();
        expect(existsSync(join(gitCommonDir,'shiploop-baseline.claim'))).toBe(true);
      }finally{await first.release();}
    }finally{box.dispose();}
  });
  it('waits for the prior writer and retains exclusive ownership', async () => {
    const box = createBaselineFixture();
    const lock = createQueuedGitPublicMetadataLock();
    const gitCommonDir = realpathSync(join(box.repos.withHead, '.git'));
    const input = () => ({ gitCommonDir, workspacePath: box.repos.withHead,
      repoIdentity: deriveObservedRepoIdentity(gitCommonDir), operationId: randomUUID() });
    try {
      const first = await lock.acquire(input());
      let entered = false;
      const waiting = lock.acquire(input()).then(lease => { entered = true; return lease; });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(entered).toBe(false);
      await first.release();
      const second = await waiting;
      expect(entered).toBe(true);
      expect(existsSync(join(gitCommonDir, 'shiploop-baseline.claim'))).toBe(true);
      await second.release();
    } finally { box.dispose(); }
  });

  it('cancels a waiter without releasing or deleting the active writer claim', async () => {
    const box = createBaselineFixture();
    const lock = createQueuedGitPublicMetadataLock();
    const gitCommonDir = realpathSync(join(box.repos.withHead, '.git'));
    const input = { gitCommonDir, workspacePath: box.repos.withHead,
      repoIdentity: deriveObservedRepoIdentity(gitCommonDir), operationId: randomUUID() };
    try {
      const first = await lock.acquire(input);
      const controller = new AbortController();
      const waiting = lock.acquire({ ...input, operationId: randomUUID(), signal: controller.signal });
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
      first.assertCurrent?.();
      await first.release();
      const next = await lock.acquire({ ...input, operationId: randomUUID() });
      await next.release();
    } finally { box.dispose(); }
  });
});
