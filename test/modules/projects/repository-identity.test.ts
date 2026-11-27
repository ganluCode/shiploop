import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, lstatSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createWorkWorkspaceAuthority } from '../../../packages/core/src/adapters/fs/work-workspace.ts';
import { repositoryDirectoryIdentities, verifyRemountedRepository, withPlannerRepositoryIdentity, readApprovedRepositoryIdentity, matchesPlanningBaselineIdentity } from '../../../packages/core/src/adapters/fs/repository-identity.ts';
import type { RepositoryBindingRecord } from '../../../packages/core/src/ports/state-store.ts';

const path = '/project/.git';
const original = { dev: 16777230n, ino: 219882587n, birthtimeNs: 1000n };

it('uses migrated approval and verifies historical planning identity without trusting path alone', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'identity-history-'));
  try {
    const common = join(root, 'repo', '.git'), approvals = join(root, 'host', 'repository-identity');
    mkdirSync(common, { recursive: true }); mkdirSync(approvals, { recursive: true, mode: 0o700 });
    const stat = lstatSync(common, { bigint: true });
    const current = repositoryDirectoryIdentities(common, stat)!;
    const old = repositoryDirectoryIdentities(common, { ...stat, dev: stat.dev + 2n })!;
    const binding = { id: 'binding', projectId: 'project', gitCommonDir: common, bindingRevision: 1,
      repoIdentity: current.legacy } as RepositoryBindingRecord;
    const shared = { bindingId: binding.id, projectId: binding.projectId, bindingRevision: 1, gitCommonDir: common };
    const legacy = { ...shared, schemaVersion: 1, legacyIdentity: old.legacy,
      previousDevice: String(stat.dev + 2n), stableIdentity: current.stable };
    const migrated = { ...shared, schemaVersion: 2, legacyIdentity: current.legacy, stableIdentity: current.stable };
    const save = (suffix: string, value: unknown) => writeFileSync(join(approvals, 'binding' + suffix + '.json'), JSON.stringify(value), { mode: 0o600 });
    save('', legacy); save('.v2', migrated);
    expect(readApprovedRepositoryIdentity(root, binding)).toBe(current.stable);
    expect(matchesPlanningBaselineIdentity(root, binding, old.legacy)).toBe(true);
    expect(matchesPlanningBaselineIdentity(root, binding, 'gitdir-sha256:' + 'a'.repeat(64))).toBe(false);
    save('.v2', { ...migrated, stableIdentity: 'replaced' });
    expect(readApprovedRepositoryIdentity(root, binding)).toBe(false);
    expect(matchesPlanningBaselineIdentity(root, binding, old.legacy)).toBe(false);
    save('.v2', migrated); save('', { ...legacy, previousDevice: '0' });
    expect(matchesPlanningBaselineIdentity(root, binding, old.legacy)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('survives a device renumbering but detects directory replacement and inode reuse', () => {
  const before = repositoryDirectoryIdentities(path, original)!;
  const after = repositoryDirectoryIdentities(path, { ...original, dev: 16777232n })!;
  expect(after.stable).toBe(before.stable);
  expect(after.legacy).not.toBe(before.legacy);
  expect(repositoryDirectoryIdentities(path, { ...original, ino: 219882588n })!.stable).not.toBe(before.stable);
  expect(repositoryDirectoryIdentities(path, { ...original, birthtimeNs: 1001n })!.stable).not.toBe(before.stable);
  expect(repositoryDirectoryIdentities('/other/.git', original)!.stable).not.toBe(before.stable);
});

it('reproduces v1 and never substitutes path-only evidence for missing metadata', () => {
  const legacy = createHash('sha256').update(path + '\0' + '16777230:219882587').digest('hex');
  expect(repositoryDirectoryIdentities(path, original)!.legacy).toBe(`gitdir-sha256:${legacy}`);
  expect(repositoryDirectoryIdentities(path, { ...original, birthtimeNs: 0n })!.stable).toBeNull();
  expect(repositoryDirectoryIdentities(path, { ...original, ino: 0n })).toBeNull();
});

it('requires exact legacy digest and current directory evidence for an explicit remount confirmation', () => {
  const old = repositoryDirectoryIdentities(path, original)!;
  const current = { ...original, dev: 16777232n };
  expect(verifyRemountedRepository(path, current, original.dev, old.legacy)).toBe(old.stable);
  expect(verifyRemountedRepository(path, current, current.dev, old.legacy)).toBeNull();
  expect(verifyRemountedRepository(path, { ...current, ino: current.ino + 1n }, original.dev, old.legacy)).toBeNull();
  expect(verifyRemountedRepository('/other/.git', current, original.dev, old.legacy)).toBeNull();
  expect(verifyRemountedRepository(path, { ...current, birthtimeNs: 0n }, original.dev, old.legacy)).toBeNull();
});

it('keeps the frozen identity only when the approved repository remains present throughout inspection', async () => {
  const old = repositoryDirectoryIdentities(path, original)!;
  const current = repositoryDirectoryIdentities(path, { ...original, dev: 16777232n })!;
  const binding: RepositoryBindingRecord = {
    id: 'binding', projectId: 'project', canonicalPath: '/project', gitCommonDir: path, repoIdentity: old.legacy,
    revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1,
  };
  const observed = { canonicalPath: '/project', gitCommonDir: path, repoIdentity: current.legacy,
    headCommit: 'a'.repeat(40), hasInitialCommit: true, hasUncommittedChanges: false };
  const inspector = { inspect: async () => observed };
  const approved = () => old.stable;
  expect((await withPlannerRepositoryIdentity(inspector, binding, approved, () => current.stable).inspect('/project')).repoIdentity).toBe(old.legacy);
  expect((await withPlannerRepositoryIdentity(inspector, binding, () => null, () => current.stable).inspect('/project')).repoIdentity).toBe(current.legacy);
  let first = true;
  const changing = () => { if (first) { first = false; return current.stable; } return null; };
  expect((await withPlannerRepositoryIdentity(inspector, binding, approved, changing).inspect('/project')).repoIdentity).not.toBe(old.legacy);
});

it('uses approved remount identity for planning claims and launch only', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'planner-authority-'));
  try {
    const canonicalPath = join(root, 'source');
    const target = join(root, 'data', 'planning');
    const gitCommonDir = join(canonicalPath, '.git');
    mkdirSync(gitCommonDir, { recursive: true });
    mkdirSync(target, { recursive: true });
    const old = repositoryDirectoryIdentities(gitCommonDir, original)!;
    const current = repositoryDirectoryIdentities(gitCommonDir, { ...original, dev: original.dev + 2n })!;
    const binding: RepositoryBindingRecord = {
      id: 'binding', projectId: 'project', canonicalPath, gitCommonDir, repoIdentity: old.legacy,
      revision: 1, bindingRevision: 1, createdAtUtcMs: 1, updatedAtUtcMs: 1,
    };
    const inspector = { inspect: async (path: string) => ({ canonicalPath: path, gitCommonDir,
      repoIdentity: current.legacy, headCommit: 'a'.repeat(40), hasInitialCommit: true, hasUncommittedChanges: false }) };
    let stable = current.stable;
    const authority = createWorkWorkspaceAuthority({
      authorizedRoots: [join(root, 'data')], inspector,
      planningInspectorForBinding: value => withPlannerRepositoryIdentity(inspector, value, () => old.stable, () => stable),
      preparationPaths: { locateProjectResource: async () => ({ absolutePath: target, projectId: binding.projectId }) } as unknown as
        import('../../../packages/core/src/ports/path-service.ts').PathService,
    });
    const claim = await authority.locatePlanningWorkspace(binding, 'feature');
    const launch = await authority.verifyPlanning!(binding, target);
    expect(authority.inspect(launch).resourceKey).toBe(authority.inspect(claim).resourceKey);
    await expect(authority.verify(binding, target)).rejects.toThrow('Workspace repository identity mismatch');
    await expect(authority.verifyPlanning!(binding, root)).rejects.toThrow('Workspace outside authorized roots');
    stable = repositoryDirectoryIdentities(gitCommonDir, { ...original, birthtimeNs: original.birthtimeNs + 1n })!.stable;
    await expect(authority.locatePlanningWorkspace(binding, 'feature')).rejects.toThrow('Workspace repository identity mismatch');
    await expect(authority.verifyPlanning!(binding, target)).rejects.toThrow('Workspace repository identity mismatch');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
