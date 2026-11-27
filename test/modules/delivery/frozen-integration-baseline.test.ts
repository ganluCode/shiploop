import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { commitAll, git, initGitRepo } from '../../helpers/git-repo.ts';
import { createGitCommitDriver } from '../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import { createCommandProcessAdapter } from '../../../packages/core/src/adapters/process/command-process.ts';
import { createProbeProcessAdapter } from '../../../packages/core/src/adapters/process/probe-process.ts';
import { deriveRepoIdentity } from '../../../packages/core/src/ports/repository-inspector.ts';

it('reads the authorized commit after the source checkout advances without changing refs or files', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shiploop-frozen-integration-')));
  try {
    initGitRepo(root);
    writeFileSync(join(root, 'base.txt'), 'authorized\n');
    const base = commitAll(root, 'authorized baseline');
    writeFileSync(join(root, 'later.txt'), 'later main change\n');
    const advanced = commitAll(root, 'advance main after authorization');
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root).trim();
    const processes = createProbeProcessAdapter({ dataRoot: common, processes: createCommandProcessAdapter() });
    const driver = createGitCommitDriver({ processes, confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) })
      .open({ repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: deriveRepoIdentity(common),
        canonicalPath: root, gitCommonDir: common, branch: 'main', baseCommit: base }, () => {});
    const before = git(['status', '--porcelain=v1'], root);
    expect((await driver.facts()).head).toBe(advanced);
    const frozen = await driver.facts(base);
    expect(frozen).toMatchObject({ head: base, message: 'authorized baseline\n' });
    expect(frozen.tree).toBe(git(['rev-parse', `${base}^{tree}`], root).trim());
    await expect(driver.facts('e'.repeat(40))).rejects.toThrow();
    await expect(driver.facts('main')).rejects.toThrow();
    expect(git(['rev-parse', 'HEAD'], root).trim()).toBe(advanced);
    expect(git(['status', '--porcelain=v1'], root)).toBe(before);
    expect(readdirSync(join(common, 'probe-processes'))).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60000);
