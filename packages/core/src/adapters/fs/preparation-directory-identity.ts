import { lstat, realpath } from 'node:fs/promises';
import type { WorkspaceBaseline } from '../../ports/workspace.js';
import type { PreparationDirectoryIdentity } from '../../ports/workspace-preparation.js';
import { repositoryDirectoryIdentities, verifyRemountedRepository } from './repository-identity.js';
import type { RepositoryDirectoryIdentity } from './repository-identity.js';

/** A device number is mount-local, not persistent identity. Reuse only the
 * existing repository remount proof, anchored independently in the registered
 * common-dir and the durable workspace checkpoint. Never guess an old device.
 * Canonical paths, actual directory types, Git registration and content/HEAD
 * validation remain the caller's mandatory before/after checks. */
export function matchesPreparationDirectory(input: {
  readonly expected: PreparationDirectoryIdentity;
  readonly actual: PreparationDirectoryIdentity;
  readonly gitCommonDir: string;
  readonly repositoryIdentity: string;
  readonly common: RepositoryDirectoryIdentity;
}): boolean {
  const { expected, actual, common } = input;
  const positive = (v: string) => /^\d{1,30}$/.test(v) && BigInt(v) > 0n;
  if (![expected.inode, expected.birthtimeNs, actual.inode, actual.birthtimeNs].every(positive)
    || ![expected.device, actual.device].every(v => /^\d{1,30}$/.test(v))
    || expected.inode !== actual.inode || expected.birthtimeNs !== actual.birthtimeNs) return false;
  if (expected.device === actual.device) return true;
  if (common.dev !== BigInt(actual.device) || common.ino <= 0n || common.birthtimeNs <= 0n) return false;
  const stable = repositoryDirectoryIdentities(input.gitCommonDir, common)?.stable;
  return stable === input.repositoryIdentity
    || verifyRemountedRepository(input.gitCommonDir, common, BigInt(expected.device), input.repositoryIdentity) !== null;
}

/** Passive identity proof shared by normal admission and exclusive startup recovery. */
export async function verifyPreparationDirectoryIdentity(baseline: WorkspaceBaseline,
  expected: PreparationDirectoryIdentity): Promise<boolean> {
  try {
    if (await realpath(baseline.canonicalPath) !== baseline.canonicalPath
      || await realpath(baseline.gitCommonDir) !== baseline.gitCommonDir) return false;
    const actual = await lstat(baseline.canonicalPath, { bigint: true });
    const common = await lstat(baseline.gitCommonDir, { bigint: true });
    if (!actual.isDirectory() || actual.isSymbolicLink() || !common.isDirectory() || common.isSymbolicLink()) return false;
    return matchesPreparationDirectory({ expected, actual: { device: String(actual.dev), inode: String(actual.ino),
      birthtimeNs: String(actual.birthtimeNs) }, gitCommonDir: baseline.gitCommonDir,
      repositoryIdentity: baseline.repoIdentity, common });
  } catch { return false; }
}
