import { expect, it } from 'vitest';
import { mkdir, writeFile, readFile, symlink, readlink, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';
import { prepareIntegrationDependencies } from '../../../packages/core/src/adapters/fs/integration-dependencies.ts';
import { createHash } from 'node:crypto';

const lock = 'lockfileVersion: "9.0"\nimporters:\n  .:\n    dependencies:\n      tool:\n        specifier: "1"\n        version: 1.0.0\n';
async function installed(root: string) {
  await mkdir(join(root, 'node_modules/tool'), { recursive: true });
  await writeFile(join(root, 'node_modules/tool/package.json'), '{"name":"tool","version":"1.0.0"}');
  await mkdir(join(root, 'node_modules/.pnpm'), { recursive: true });
  await writeFile(join(root, 'node_modules/.pnpm/lock.yaml'), lock);
}

it('accepts pnpm peer hashes, local directory packages and omitted optional foreign-platform packages', async () => {
  const box = createTempSandbox('integration-dependencies-pnpm-layout-');
  try {
    const root = box.path;
    const peer = `tool@1.0.0(peer@${'1'.repeat(160)})`;
    const raw = peer.replace(/\)$/, '').replace(/\)\(|\(|\)/g, '_');
    const folder = raw.slice(0, 87) + '_' + createHash('sha256').update(raw).digest('hex').slice(0, 32);
    const local = 'local-tool@file:../local-tool';
    const foreignOs = process.platform === 'win32' ? 'darwin' : 'win32';
    const data = JSON.stringify({ lockfileVersion: '9.0', importers: { '.': { dependencies: {
      tool: { specifier: '1', version: peer.slice('tool@'.length) },
      'local-tool': { specifier: 'file:../local-tool', version: 'file:../local-tool' },
    } } }, packages: { 'tool@1.0.0': {}, [local]: { resolution: { type: 'directory', directory: '../local-tool' } },
      'foreign@1.0.0': { os: [foreignOs] } },
      snapshots: { [peer]: {}, [local]: {}, 'foreign@1.0.0': { optional: true } } });
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { tool: '1', 'local-tool': 'file:../local-tool' } }));
    await writeFile(join(root, 'pnpm-lock.yaml'), data);
    for (const [path, name, version] of [
      [`node_modules/.pnpm/${folder}/node_modules/tool`, 'tool', '1.0.0'],
      ['node_modules/.pnpm/local-tool@file+..+local-tool/node_modules/local-tool', 'local-tool', '2.0.0'],
    ]) {
      await mkdir(join(root, path!), { recursive: true });
      await writeFile(join(root, path!, 'package.json'), JSON.stringify({ name, version }));
    }
    await writeFile(join(root, 'node_modules/.pnpm/lock.yaml'), data);
    await symlink(`.pnpm/${folder}/node_modules/tool`, join(root, 'node_modules/tool'));
    await symlink('.pnpm/local-tool@file+..+local-tool/node_modules/local-tool', join(root, 'node_modules/local-tool'));
    const opts = { workspace: root, candidates: [], stagingRoot: join(root, 'staging'), assertCurrent: async () => {} };
    await expect(prepareIntegrationDependencies(opts)).resolves.toMatchObject({ outcome: 'existing' });
    await writeFile(join(root, 'node_modules/local-tool/package.json'), '{"name":"wrong-package","version":"2.0.0"}');
    await expect(prepareIntegrationDependencies(opts)).rejects.toMatchObject({ details: { packages: expect.arrayContaining(['local-tool']) } });
  } finally { box.cleanup(); }
});

it('copies only an exactly matching installed dependency tree without modifying either package manifest', async () => {
  const box = createTempSandbox('integration-dependencies-');
  try {
    const workspace = join(box.path, 'integration'), source = join(box.path, 'predecessor');
    for (const root of [workspace, source]) {
      await mkdir(root); await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"1"}}');
      await writeFile(join(root, 'pnpm-lock.yaml'), lock);
    }
    await mkdir(join(source, 'node_modules/tool'), { recursive: true });
    await installed(source);
    await writeFile(join(source, 'node_modules/tool/index.js'), 'original');
    await symlink('tool', join(source, 'node_modules/alias'));
    const options = { workspace, candidates: [source], stagingRoot: join(box.path, 'staging'), assertCurrent: async () => {} };
    expect(await prepareIntegrationDependencies(options)).toMatchObject({ outcome: 'prepared' });
    expect(await readlink(join(workspace, 'node_modules/alias'))).toBe('tool');
    await writeFile(join(source, 'node_modules/tool/index.js'), 'changed');
    expect(await readFile(join(workspace, 'node_modules/tool/index.js'), 'utf8')).toBe('original');
    expect(await prepareIntegrationDependencies(options)).toMatchObject({ outcome: 'existing' });
    expect(await readFile(join(workspace, 'pnpm-lock.yaml'), 'utf8')).toBe(lock);
    expect(await readdir(options.stagingRoot)).toEqual([]);
  } finally { box.cleanup(); }
});

for (const kind of ['missing-package', 'stale-lock', 'wrong-version', 'unverified-install'] as const) {
  it(`does not trust an existing node_modules: ${kind}`, async () => {
    const box = createTempSandbox('integration-dependencies-incomplete-');
    try {
      const root = join(box.path, 'integration');
      await mkdir(root); await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"1"}}');
      await writeFile(join(root, 'pnpm-lock.yaml'), lock);
      if (kind !== 'missing-package') await installed(root);
      else await mkdir(join(root, 'node_modules/.pnpm'), { recursive: true });
      if (kind === 'stale-lock') await writeFile(join(root, 'node_modules/.pnpm/lock.yaml'), 'old');
      if (kind === 'wrong-version') await writeFile(join(root, 'node_modules/tool/package.json'), '{"name":"tool","version":"0.0.1"}');
      if (kind === 'unverified-install') await writeFile(join(root, 'node_modules/.pnpm/lock.yaml'), '');
      await expect(prepareIntegrationDependencies({ workspace: root, candidates: [], stagingRoot: join(box.path, 'staging'), assertCurrent: async () => {} }))
        .rejects.toMatchObject({ details: { reason: expect.stringMatching(/^integration_dependenc/), packages: expect.any(Array) } });
    } finally { box.cleanup(); }
  });
}

it('replaces an incomplete generated tree from a verified source and preserves the old tree', async () => {
  const box = createTempSandbox('integration-dependencies-repair-');
  try {
    const workspace = join(box.path, 'integration'), source = join(box.path, 'source');
    for (const root of [workspace, source]) {
      await mkdir(root); await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"1"}}');
      await writeFile(join(root, 'pnpm-lock.yaml'), lock);
    }
    await installed(source); await mkdir(join(workspace, 'node_modules'));
    const result = await prepareIntegrationDependencies({ workspace, candidates: [source], stagingRoot: join(box.path, 'staging'), assertCurrent: async () => {} });
    expect(result.outcome).toBe('prepared');
    expect(await readFile(join(workspace, 'node_modules/tool/package.json'), 'utf8')).toContain('1.0.0');
    expect(await readdir(join(box.path, 'staging'))).toHaveLength(1);
  } finally { box.cleanup(); }
});

it('rejects a mismatching dependency source instead of borrowing another branch environment', async () => {
  const box = createTempSandbox('integration-dependencies-mismatch-');
  try {
    const workspace = join(box.path, 'integration'), source = join(box.path, 'predecessor');
    for (const root of [workspace, source]) { await mkdir(root); await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"1"}}'); }
    await writeFile(join(workspace, 'pnpm-lock.yaml'), 'new'); await writeFile(join(source, 'pnpm-lock.yaml'), 'old');
    await mkdir(join(source, 'node_modules'));
    await expect(prepareIntegrationDependencies({ workspace, candidates: [source], stagingRoot: join(box.path, 'staging'), assertCurrent: async () => {} }))
      .rejects.toMatchObject({ details: { reason: 'integration_dependencies_missing' } });
    expect(existsSync(join(workspace, 'node_modules'))).toBe(false);
  } finally { box.cleanup(); }
});

it('checks pnpm transitive packages even when the direct dependency and installation lock match', async () => {
  const box = createTempSandbox('integration-dependencies-transitive-');
  try {
    const root = box.path;
    const completeLock = `${lock}packages:\n  nested@2.0.0: {}\nsnapshots:\n  nested@2.0.0: {}\n`;
    await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"1"}}');
    await writeFile(join(root, 'pnpm-lock.yaml'), completeLock);
    await installed(root);
    await writeFile(join(root, 'node_modules/.pnpm/lock.yaml'), completeLock);
    const options = { workspace: root, candidates: [], stagingRoot: join(root, 'staging'), checkKeys: ['feature-tests'], assertCurrent: async () => {} };
    await expect(prepareIntegrationDependencies(options)).rejects.toMatchObject({ details: { packages: ['nested'], checkKeys: ['feature-tests'] } });
    await mkdir(join(root, 'node_modules/.pnpm/nested@2.0.0/node_modules/nested'), { recursive: true });
    await writeFile(join(root, 'node_modules/.pnpm/nested@2.0.0/node_modules/nested/package.json'), '{"version":"2.0.0"}');
    await expect(prepareIntegrationDependencies(options)).resolves.toMatchObject({ outcome: 'existing' });
  } finally { box.cleanup(); }
});

for (const corrupt of ['installation-lock', 'package-manifest'] as const) {
  it(`reports structured dependency diagnostics for malformed npm ${corrupt}`, async () => {
    const box = createTempSandbox('integration-dependencies-npm-');
    try {
      const root = box.path;
      await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"1"}}');
      const npmLock = JSON.stringify({ packages: { 'node_modules/tool': { version: '1.0.0' } } });
      await writeFile(join(root, 'package-lock.json'), npmLock);
      await mkdir(join(root, 'node_modules/tool'), { recursive: true });
      await writeFile(join(root, 'node_modules/.package-lock.json'), corrupt === 'installation-lock' ? '{' : npmLock);
      await writeFile(join(root, 'node_modules/tool/package.json'), corrupt === 'package-manifest' ? '{' : '{"version":"1.0.0"}');
      await expect(prepareIntegrationDependencies({ workspace: root, candidates: [], stagingRoot: join(root, 'staging'), checkKeys: ['tests'], assertCurrent: async () => {} }))
        .rejects.toMatchObject({ details: { reason: 'integration_dependencies_incomplete', checkKeys: ['tests'], packages: expect.any(Array) } });
    } finally { box.cleanup(); }
  });
}

it('requires npm installation files and lockfile declarations to match the manifest', async () => {
  const box = createTempSandbox('integration-dependencies-npm-complete-');
  try {
    const root = box.path;
    const lockfile = { packages: { '': { dependencies: { tool: '1' } },
      'node_modules/tool': { version: '1.0.0' }, 'node_modules/nested': { version: '2.0.0' } } };
    await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"1"}}');
    await writeFile(join(root, 'package-lock.json'), JSON.stringify(lockfile));
    await mkdir(join(root, 'node_modules/tool'), { recursive: true });
    await writeFile(join(root, 'node_modules/.package-lock.json'), JSON.stringify(lockfile));
    await writeFile(join(root, 'node_modules/tool/package.json'), '{"version":"1.0.0"}');
    const options = { workspace: root, candidates: [], stagingRoot: join(root, 'staging'), assertCurrent: async () => {} };
    await expect(prepareIntegrationDependencies(options)).rejects.toMatchObject({ details: { packages: ['node_modules/nested'] } });
    await mkdir(join(root, 'node_modules/nested'));
    await writeFile(join(root, 'node_modules/nested/package.json'), '{"version":"2.0.0"}');
    await expect(prepareIntegrationDependencies(options)).resolves.toMatchObject({ outcome: 'existing' });
    await writeFile(join(root, 'package.json'), '{"dependencies":{"tool":"2"}}');
    await expect(prepareIntegrationDependencies(options)).rejects.toMatchObject({ details: { packages: ['tool'] } });
  } finally { box.cleanup(); }
});
