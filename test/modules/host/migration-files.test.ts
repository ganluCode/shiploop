import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, statfs, symlink, truncate, writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { archive, copyTree, preflight, scan, verifyArchive } from '../../../packages/host/src/storage/migration-files.ts';

const DEPS = 'projects/project-one/integrations/integration-one/node_modules';
const NO_PROGRESS = () => {};
const hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('data-root migration files', () => {
  let sandbox: string;
  let source: string;
  let staging: string;
  let backup: string;

  beforeEach(async () => {
    sandbox = await mkdtemp(join(await realpath(process.cwd()), '.migration-files-test-'));
    source = join(sandbox, 'source');
    staging = join(sandbox, 'staging');
    backup = join(sandbox, 'backup');
    for (const path of [source, staging, backup]) await mkdir(path, { mode: 0o700 });
  });

  afterEach(async () => { if (sandbox) await rm(sandbox, { recursive: true, force: true }); });

  async function put(root: string, name: string, data: string | Buffer, mode = 0o600): Promise<string> {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, data, { mode });
    return path;
  }

  async function persistentAndRuntimeFiles(): Promise<string[]> {
    for (const [name, data] of [
      ['core.sqlite', 'db'], ['core.sqlite-wal', 'wal'], ['projects/one/artifacts/file', 'artifact'],
      ['host/debug.json', '{}'], ['host/repository-identity/one.json', '{}'],
      ['pi/auth.json', '{}'], ['pi/runtime.json', '{}'], ['pi/sessions/one', 'session'],
      ['projects/one/artifacts/writer.lock', 'not a Host lock'],
    ]) await put(source, name, data);
    const excluded = [
      'host/discovery.json', 'host/auth.token', 'host/writer.lock', 'host/migration.id',
      'host/.auth.token.11111111-1111-4111-8111-111111111111.tmp',
      'host/.discovery.json.11111111-1111-4111-8111-111111111111.tmp',
      'host/pi-work/invocation-foo/bootstrap.json', 'pi/auth.lock',
      'pi/.auth-11111111-1111-4111-8111-111111111111',
    ];
    for (const name of excluded) await put(source, name, 'fake transient');
    return excluded;
  }

  async function dependencies(): Promise<void> {
    await put(source, `${DEPS}/pino/bin.js`, '#!/bin/sh\n', 0o700);
    await mkdir(join(source, DEPS, '.bin'));
    await symlink('../pino/bin.js', join(source, DEPS, '.bin/pino'));
    await symlink('pino', join(source, DEPS, '.bin/pino-alias'));
    const binary = await put(source, `${DEPS}/@esbuild/macos/bin/esbuild`, Buffer.from([0, 1, 2, 3]), 0o700);
    const second = join(source, DEPS, 'esbuild/bin/esbuild');
    await mkdir(dirname(second), { recursive: true });
    await link(binary, second);
  }

  it('uses the same exclusions for preflight, scan, and copy and retains persistent Host and SQLite files', async () => {
    const excluded = await persistentAndRuntimeFiles();
    const manifest = await scan(source);
    const target = join(sandbox, 'next data root');
    expect(await preflight(source, target, backup)).toEqual({ bytes: manifest.bytes, files: 9 });
    await expect(lstat(target)).rejects.toHaveProperty('code', 'ENOENT');
    await writeFile(join(source, excluded[0]), 'different runtime contents');
    await mkdir(join(source, 'empty'));
    expect((await scan(source)).digest).not.toBe(manifest.digest);
    await rm(join(source, 'empty'), { recursive: true });
    expect(await scan(source)).toEqual(manifest);

    const progress: number[] = [];
    await copyTree(source, staging, bytes => progress.push(bytes));
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(manifest.bytes);
    expect(await scan(staging)).toEqual(manifest);
    expect(await readFile(join(staging, 'pi/auth.json'), 'utf8')).toBe('{}');
    expect(await readFile(join(staging, 'core.sqlite-wal'), 'utf8')).toBe('wal');
    for (const name of excluded) await expect(lstat(join(staging, name))).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('resumes an interrupted file, repairs same-size wrong data, and leaves matching files unchanged', async () => {
    const finished = await put(source, 'a-finished', 'complete');
    const payload = Buffer.alloc(330_000, 102);
    await put(source, 'b-large', payload);
    const corrupt = await put(source, 'c-corrupt', 'good');
    await put(source, 'd-oversize', 'prefix');
    await put(staging, 'd-oversize', 'prefix obsolete tail');
    await put(source, 'e-empty', '');
    const stagedFinished = await put(staging, 'a-finished', await readFile(finished));
    const mtime = (await lstat(stagedFinished, { bigint: true })).mtimeNs;
    await put(staging, 'c-corrupt', 'evil');
    await expect(copyTree(source, staging, bytes => {
      if (bytes > 100_000) throw new Error('simulated interrupt');
    })).rejects.toThrow('simulated interrupt');
    const partialPath = join(staging, 'b-large');
    const partial = await readFile(partialPath);
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(payload.length);
    expect(partial.equals(payload.subarray(0, partial.length))).toBe(true);
    const partialInode = (await lstat(partialPath, { bigint: true })).ino;

    const progress: number[] = [];
    await copyTree(source, staging, bytes => progress.push(bytes));
    expect((await lstat(partialPath, { bigint: true })).ino).toBe(partialInode);
    expect((await lstat(stagedFinished, { bigint: true })).mtimeNs).toBe(mtime);
    expect(await readFile(join(staging, 'c-corrupt'))).toEqual(await readFile(corrupt));
    const manifest = await scan(source);
    expect(await scan(staging)).toEqual(manifest);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(manifest.bytes);
  });

  it('preserves internal relative node_modules links and independently copies each hard-linked file', async () => {
    await dependencies();
    const manifest = await scan(source);
    expect(manifest).toMatchObject({ files: 3, bytes: 18 });
    expect(await preflight(source, join(sandbox, 'next'))).toEqual({ files: 3, bytes: 18 });
    await copyTree(source, staging, NO_PROGRESS);
    expect(await scan(staging)).toEqual(manifest);
    await copyTree(source, staging, NO_PROGRESS);
    const alias = join(staging, DEPS, '.bin/pino-alias');
    expect(await readlink(alias)).toBe('pino');
    expect(await readFile(alias, 'utf8')).toBe('#!/bin/sh\n');
    const paths = ['@esbuild/macos/bin/esbuild', 'esbuild/bin/esbuild'];
    const [first, second] = await Promise.all(paths.map(path => lstat(join(staging, DEPS, path), { bigint: true })));
    expect(first.ino).not.toBe(second.ino);
    expect(first.nlink).toBe(1n);
    expect(second.nlink).toBe(1n);
    expect(first.mode & 0o777n).toBe(0o700n);
  });

  it.each(['absolute', 'escape', 'chained escape', 'dangling', 'cycle'])('rejects a %s dependency symlink', async kind => {
    await put(source, `${DEPS}/pino/bin.js`, 'persistent');
    await put(source, 'outside', 'outside dependency directory');
    const modules = join(source, DEPS);
    const cursor = join(modules, 'entry');
    if (kind === 'absolute') await symlink(join(modules, 'pino'), cursor);
    if (kind === 'escape') await symlink('../node_modules/pino', cursor);
    if (kind === 'chained escape') {
      await symlink('pino', join(modules, 'pivot'));
      await symlink('pivot/../../node_modules/pino', cursor);
    }
    if (kind === 'dangling') await symlink('not-present', cursor);
    if (kind === 'cycle') {
      await symlink('second', cursor);
      await symlink('entry', join(modules, 'second'));
    }
    await expect(scan(source)).rejects.toThrow(/符号链接/);
    await expect(copyTree(source, staging, NO_PROGRESS)).rejects.toThrow(/符号链接/);
    expect(await readdir(staging)).toEqual([]);
    await expect(archive(source, join(backup, 'invalid.tar.gz'))).rejects.toThrow(/符号链接/);
  });

  it('rejects links outside node_modules and dependency hard links with unlisted aliases', async () => {
    const ordinary = await put(source, 'persistent', 'ordinary');
    const unexpected = join(source, 'unexpected');
    await symlink('persistent', unexpected);
    await expect(preflight(source, join(sandbox, 'next'))).rejects.toThrow(/符号链接/);
    await rm(unexpected);
    await link(ordinary, unexpected);
    await expect(scan(source)).rejects.toThrow(/硬链接/);
    await rm(unexpected);

    const skipped = await put(source, 'host/auth.token', 'excluded');
    await mkdir(join(source, DEPS), { recursive: true });
    await link(skipped, join(source, DEPS, 'alias'));
    await expect(scan(source)).rejects.toThrow(/清单外/);
  });

  it('refuses overlapping/symlinked paths, dangling destinations, and changes to unrelated staging entries', async () => {
    await put(source, 'file', 'source');
    const alias = join(sandbox, 'alias');
    await symlink(source, alias);
    await expect(preflight(alias, join(sandbox, 'next'))).rejects.toThrow(/符号链接/);
    await expect(preflight(source, join(alias, 'next'))).rejects.toThrow(/符号链接/);
    await expect(preflight(source, join(source, 'next'))).rejects.toThrow(/源目录内/);
    await expect(preflight(source, join(sandbox, 'next'), alias)).rejects.toThrow(/符号链接/);
    await expect(preflight(source, join(sandbox, 'next'), source)).rejects.toThrow(/源目录内/);
    await expect(preflight(source, 'relative')).rejects.toThrow(/绝对路径/);
    await expect(preflight(source, `${alias}/../next`)).rejects.toThrow(/绝对路径/);
    await expect(preflight(source, staging)).rejects.toThrow(/已存在/);
    const dangling = join(sandbox, 'dangling');
    await symlink('no-such', dangling);
    await expect(preflight(source, dangling)).rejects.toThrow(/已存在/);
    await expect(copyTree(source, source, NO_PROGRESS)).rejects.toThrow(/重叠/);
    await expect(copyTree(source, sandbox, NO_PROGRESS)).rejects.toThrow(/重叠/);
    const nested = join(source, 'nested');
    await mkdir(nested);
    await expect(copyTree(source, nested, NO_PROGRESS)).rejects.toThrow(/重叠/);

    const outside = await put(sandbox, 'unchanged', 'untouched');
    await symlink(outside, join(staging, 'file'));
    await expect(copyTree(source, staging, NO_PROGRESS)).rejects.toThrow(/符号链接/);
    await rm(join(staging, 'file'));
    await put(staging, 'host/migration.id', 'stale runtime data');
    await expect(copyTree(source, staging, NO_PROGRESS)).rejects.toThrow(/意外条目/);
    expect(await readFile(outside, 'utf8')).toBe('untouched');
    expect(await readFile(join(staging, 'host/migration.id'), 'utf8')).toBe('stale runtime data');
  });

  it.skipIf(process.getuid?.() === 0)('checks permissions for source files and destination and archive directories', async () => {
    const file = await put(source, 'private', 'private');
    await chmod(file, 0);
    try {
      await expect(preflight(source, join(sandbox, 'next'))).rejects.toHaveProperty('code', 'EACCES');
      await expect(archive(source, join(backup, 'unreadable.tar.gz'))).rejects.toThrow(/tar/);
      expect(await readdir(backup)).toEqual([]);
    } finally {
      await chmod(file, 0o600);
    }
    await chmod(backup, 0o500);
    try {
      await expect(preflight(source, join(backup, 'next'))).rejects.toHaveProperty('code', 'EACCES');
      await expect(preflight(source, join(sandbox, 'next'), backup)).rejects.toHaveProperty('code', 'EACCES');
    } finally {
      await chmod(backup, 0o700);
    }
  });

  it('rejects special files without opening them', async () => {
    execFileSync('/usr/bin/mkfifo', [join(source, 'fifo')]);
    await expect(preflight(source, join(sandbox, 'next'))).rejects.toHaveProperty('code', 'migration_special_file');
    await expect(scan(source)).rejects.toHaveProperty('code', 'migration_special_file');
    await expect(copyTree(source, staging, NO_PROGRESS)).rejects.toHaveProperty('code', 'migration_special_file');
    expect(await readdir(staging)).toEqual([]);
  });

  it('budgets both operations on the same volume without reading the large sparse source', async () => {
    const { bsize, bavail } = await statfs(sandbox, { bigint: true });
    const size = (bsize * bavail * 3n) / 5n;
    const sparse = await put(source, 'sparse', '');
    await truncate(sparse, Number(size));
    expect(await preflight(source, join(sandbox, 'next'))).toEqual({ bytes: Number(size), files: 1 });
    await expect(preflight(source, join(sandbox, 'next'), backup)).rejects.toHaveProperty('code', 'migration_target_no_space');
    expect(await readdir(backup)).toEqual([]);
  });

  it('publishes a private verified tar.gz and restores the manifest, links, unusual names, and empty directories', async () => {
    const excluded = await persistentAndRuntimeFiles();
    await dependencies();
    await put(source, '-C/中文\n@literal', 'payload');
    await mkdir(join(source, 'empty'));
    const output = join(backup, 'saved data.tar.gz');
    const digest = await archive(source, output);
    expect(digest).toBe(hex(await readFile(output)));
    expect((await lstat(output)).mode & 0o777).toBe(0o600);
    await verifyArchive(output, digest);
    await expect(verifyArchive(output, '0'.repeat(64))).rejects.toThrow(/SHA-256 不匹配/);
    await expect(verifyArchive(output, `${digest}\n`)).rejects.toThrow(/格式无效/);
    await expect(archive(source, output)).rejects.toThrow(/已存在/);
    await expect(archive(source, join(source, 'invalid.tar.gz'))).rejects.toThrow(/源目录内/);
    expect(await readdir(backup)).toEqual(['saved data.tar.gz']);

    execFileSync('/usr/bin/tar', ['-xzf', output, '-C', staging]);
    expect(await scan(staging)).toEqual(await scan(source));
    for (const name of excluded) await expect(lstat(join(staging, name))).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('rejects corrupted gzip, truncated tar, and symlinked archive paths even with an otherwise matching digest', async () => {
    await put(source, 'persisted', 'persistent');
    const output = join(backup, 'valid.tar.gz');
    const digest = await archive(source, output);
    const compressed = await readFile(output);
    const truncGzip = compressed.subarray(0, 12);
    const brokenGzip = await put(backup, 'broken.gz', truncGzip);
    await expect(verifyArchive(brokenGzip, hex(truncGzip))).rejects.toThrow();
    const truncatedTar = gzipSync(gunzipSync(compressed).subarray(0, -1024));
    const brokenTar = await put(backup, 'broken.tar.gz', truncatedTar);
    await expect(verifyArchive(brokenTar, hex(truncatedTar))).rejects.toThrow(/tar/);
    const symlinkPath = join(backup, 'link.tar.gz');
    await symlink(output, symlinkPath);
    await expect(verifyArchive(symlinkPath, digest)).rejects.toThrow(/普通文件/);
  });

  it('creates and verifies a backup for an empty tree', async () => {
    expect(await preflight(source, join(sandbox, 'next'), backup)).toEqual({ bytes: 0, files: 0 });
    const output = join(backup, 'empty.tar.gz');
    await verifyArchive(output, await archive(source, output));
  });
});
