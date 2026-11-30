import { describe, expect, it } from 'vitest';
import { repositoryDirectoryIdentities } from '../../../packages/core/src/adapters/fs/repository-identity.ts';
import { matchesPreparationDirectory } from '../../../packages/core/src/adapters/fs/preparation-directory-identity.ts';

const commonPath = '/source/.git';
const common = { dev: 34n, ino: 111n, birthtimeNs: 123456789n };
const expectedRepository = repositoryDirectoryIdentities(commonPath, { ...common, dev: 31n })!.legacy;
const before = { device: '31', inode: '222', birthtimeNs: '987654321' };
const after = { ...before, device: '34' };
const match = (changes: Partial<Parameters<typeof matchesPreparationDirectory>[0]> = {}) => matchesPreparationDirectory({
  expected: before, actual: after, gitCommonDir: commonPath, repositoryIdentity: expectedRepository, common, ...changes,
});

describe('durable preparation directory across a verified repository remount', () => {
  it('accepts unchanged identities and verifies old device through the independently registered Git directory', () => {
    expect(match({ actual: before })).toBe(true);
    expect(match()).toBe(true);
  });
  it.each([
    { actual: { ...after, inode: '223' } },
    { actual: { ...after, birthtimeNs: '987654322' } },
    { actual: { ...after, device: '35' } },
    { common: { ...common, ino: 112n } },
    { common: { ...common, birthtimeNs: 0n } },
    { gitCommonDir: '/foreign/.git' },
    { repositoryIdentity: 'gitdir-sha256:' + 'a'.repeat(64) },
    { expected: { ...before, birthtimeNs: '0' }, actual: { ...after, birthtimeNs: '0' } },
  ])('rejects replacement, cross-volume movement or missing independent proof: %#', changes => {
    expect(match(changes)).toBe(false);
  });
  it('accepts the exact stable repository binding without guessing an old repository device', () => {
    const repositoryIdentity = repositoryDirectoryIdentities(commonPath, common)!.stable!;
    expect(match({ repositoryIdentity })).toBe(true);
    expect(match({ repositoryIdentity, common: { ...common, birthtimeNs: common.birthtimeNs + 1n } })).toBe(false);
    expect(match({ repositoryIdentity: 'path-only' })).toBe(false);
  });
});
