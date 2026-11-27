import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_IDENTITY_PREFIX } from '../../ports/repository-inspector.js';
import type { RepositoryInspector } from '../../ports/repository-inspector.js';
import type { RepositoryBindingRecord } from '../../ports/state-store.js';

export interface RepositoryDirectoryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}

function digest(value: string): string {
  return REPO_IDENTITY_PREFIX + createHash('sha256').update(value, 'utf8').digest('hex');
}

function stableIdentity(path: string, stat: Pick<RepositoryDirectoryIdentity, 'ino' | 'birthtimeNs'>): string | null {
  return stat.ino > 0n && stat.birthtimeNs > 0n ? digest('v2\0' + path + '\0' + stat.ino + ':' + stat.birthtimeNs) : null;
}

export function repositoryDirectoryIdentities(path: string, stat: RepositoryDirectoryIdentity) {
  if (stat.ino <= 0n) return null;
  return {
    legacy: digest(path + '\0' + Number(stat.dev) + ':' + Number(stat.ino)),
    stable: stableIdentity(path, stat),
  };
}

/** An operator supplies the old device number; never guess it from the mount path. */
export function verifyRemountedRepository(path: string, stat: RepositoryDirectoryIdentity, previousDevice: bigint,
  expectedLegacyIdentity: string): string | null {
  if (previousDevice < 0n) return null;
  const previous = repositoryDirectoryIdentities(path, { ...stat, dev: previousDevice });
  return previous?.legacy === expectedLegacyIdentity ? previous.stable : null;
}

export function readStableRepositoryIdentity(path: string): string | null {
  try {
    if (realpathSync(path) !== path) return null;
    const stat = lstatSync(path, { bigint: true });
    return stat.isDirectory() ? stableIdentity(path, stat) : null;
  } catch { return null; }
}

const historicalIdentities = new Map<string, Set<string>>();

export function matchesRepositoryIdentity(observed: string, expected: string): boolean {
  return observed === expected || historicalIdentities.get(observed)?.has(expected) === true;
}

/** Capture verified aliases before serving repository operations. */
export function loadRepositoryIdentityAliases(dataRoot: string, bindings: readonly RepositoryBindingRecord[]): ReadonlyMap<string, string> {
  const active = new Map<string, string>();
  for (const binding of bindings) {
    const path = binding.gitCommonDir;
    if (path === null) continue;
    const stable = readStableRepositoryIdentity(path);
    if (stable === null || stable === binding.repoIdentity) continue;
    try {
      const migrated = readPlannerRepositoryApproval(dataRoot, binding, true);
      if (migrated === false) continue;
      if (migrated !== stable) {
        const approval = readPlannerRepositoryApproval(dataRoot, binding);
        if (approval === false) continue;
        // Only the one-time import reads the live device number.
        if (approval !== stable) {
          const stat = lstatSync(path, { bigint: true });
          if (repositoryDirectoryIdentities(path, stat)?.legacy !== binding.repoIdentity) continue;
        }
        if (readStableRepositoryIdentity(path) !== stable) continue;
        const dir = join(dataRoot, 'host', 'repository-identity');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const parent = lstatSync(dir);
        if (realpathSync(dir) !== dir || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) continue;
        writeFileSync(join(dir, binding.id + '.v2.json'), JSON.stringify({
          schemaVersion: 2, bindingId: binding.id, projectId: binding.projectId,
          bindingRevision: binding.bindingRevision, gitCommonDir: path,
          legacyIdentity: binding.repoIdentity, stableIdentity: stable,
        }), { flag: 'wx', mode: 0o600 });
      }
      let identities = historicalIdentities.get(stable);
      if (!identities) historicalIdentities.set(stable, identities = new Set());
      identities.add(binding.repoIdentity);
      active.set(stable, binding.repoIdentity);
    } catch {
      // Unverifiable bindings remain unavailable until explicitly rebound.
    }
  }
  return active;
}

export function readPlannerRepositoryApproval(dataRoot: string, binding: RepositoryBindingRecord, migrated = false): string | null | false {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(binding.id) || binding.gitCommonDir === null) return null;
  const dir = join(dataRoot, 'host', 'repository-identity');
  const file = join(dir, binding.id + (migrated ? '.v2.json' : '.json'));
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    if (realpathSync(dir) !== dir) return false;
    const parent = lstatSync(dir);
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) return false;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== parent.uid || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 8192) return false;
      const buf = Buffer.alloc(8193);
      const bytes = readSync(fd, buf);
      if (bytes !== stat.size) return false;
      const v = JSON.parse(buf.toString('utf8', 0, bytes));
      if (migrated) {
        return v.schemaVersion === 2 && v.bindingId === binding.id && v.projectId === binding.projectId
          && v.bindingRevision === binding.bindingRevision && v.gitCommonDir === binding.gitCommonDir
          && v.legacyIdentity === binding.repoIdentity && typeof v.stableIdentity === 'string'
          && v.stableIdentity === readStableRepositoryIdentity(binding.gitCommonDir) ? v.stableIdentity : false;
      }
      if (v.schemaVersion !== 1 || v.bindingId !== binding.id || v.projectId !== binding.projectId ||
        v.bindingRevision !== binding.bindingRevision || v.gitCommonDir !== binding.gitCommonDir ||
        typeof v.legacyIdentity !== 'string' || !/^\d{1,20}$/.test(v.previousDevice) ||
        typeof v.previousDevice !== 'string' || typeof v.stableIdentity !== 'string') return false;
      const gitStat = lstatSync(binding.gitCommonDir, { bigint: true });
      if (!gitStat.isDirectory() || verifyRemountedRepository(binding.gitCommonDir, gitStat,
        BigInt(v.previousDevice), v.legacyIdentity) !== v.stableIdentity) return false;
      if (v.legacyIdentity !== binding.repoIdentity
        && repositoryDirectoryIdentities(binding.gitCommonDir, gitStat)?.legacy !== binding.repoIdentity) return false;
      return v.stableIdentity;
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return false;
  }
}

/** A verified migration supersedes device-dependent v1 approval, including invalid v2 rejection. */
export function readApprovedRepositoryIdentity(dataRoot: string, binding: RepositoryBindingRecord): string | null | false {
  const migrated = readPlannerRepositoryApproval(dataRoot, binding, true);
  return migrated === null ? readPlannerRepositoryApproval(dataRoot, binding) : migrated;
}

/** Accept historical frozen identities only through both binding migration and original remount proof. */
export function matchesPlanningBaselineIdentity(dataRoot: string, binding: RepositoryBindingRecord, expected: string): boolean {
  if (expected === binding.repoIdentity) return true;
  const migrated = readPlannerRepositoryApproval(dataRoot, binding, true);
  if (typeof migrated !== 'string') return false;
  return readPlannerRepositoryApproval(dataRoot, { ...binding, repoIdentity: expected }) === migrated;
}

/** Preserve the frozen binding identity only while the approved directory still matches. */
export function withPlannerRepositoryIdentity(inspector: RepositoryInspector, binding: RepositoryBindingRecord,
  findApprovedIdentity: (binding: RepositoryBindingRecord) => string | null | false,
  observe = readStableRepositoryIdentity): RepositoryInspector {
  return { async inspect(path) {
    const common = binding.gitCommonDir;
    const approved = common === null ? null : findApprovedIdentity(binding);
    const before = common !== null && typeof approved === 'string' ? observe(common) : null;
    const inspected = await inspector.inspect(path);
    if (common === null || approved === null || inspected.gitCommonDir !== common) return inspected;
    // When an approval exists, do not allow a matching legacy digest to bypass it.
    const after = observe(common);
    return { ...inspected, repoIdentity: before === approved && after === approved ? binding.repoIdentity : '' };
  } };
}
