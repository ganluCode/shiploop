/** Phase-only Core lock contender, supervised by CommandProcessPort. */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGitPublicMetadataLock } from '../../../packages/core/src/adapters/fs/git-public-metadata-lock.ts';
import type { GitPublicMetadataLockInput } from '../../../packages/core/src/ports/git-public-metadata-lock.ts';
const [serialized, root] = process.argv.slice(2);
const input: GitPublicMetadataLockInput = JSON.parse(serialized);
const lock = createGitPublicMetadataLock();
try { await lock.acquire(input); throw new Error('overlap'); }
catch (error) {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'resource_busy') throw error;
  writeFileSync(join(root, 'contender.waiting'), JSON.stringify({owner: input.operationId, code: error.code}));
}
// Wait is in the Core operation harness; production lock itself returns busy immediately.
await new Promise<void>((resolve, reject) => {
  const timer = setInterval(() => { if (existsSync(join(root, 'holder.released'))) {clearInterval(timer); clearTimeout(deadline); resolve();} }, 10);
  const deadline = setTimeout(() => {clearInterval(timer); reject(new Error('holder_release_timeout'));}, 10000);
});
const lease = await lock.acquire(input);
try { lease.assertCurrent?.(); writeFileSync(join(root, 'contender.effect'), input.operationId); }
finally {await lease.release();}
