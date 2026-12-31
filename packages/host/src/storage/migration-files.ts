import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { access, link, lstat, mkdir, mkdtemp, open, readdir, readlink, rm, statfs, symlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { AUTH_TOKEN_RELATIVE_PATH, DISCOVERY_RELATIVE_PATH, WRITER_LOCK_RELATIVE_PATH } from './layout.js';

const NO_FOLLOW = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const TAR = '/usr/bin/tar';
const TAR_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8', COPYFILE_DISABLE: '1' };
const BLOCK = 512n;

interface Entry {
  readonly name: string;
  readonly stat: BigIntStats;
  readonly linkTarget?: string;
}

interface Tree {
  readonly entries: Entry[];
  readonly bytes: number;
  readonly files: number;
}

interface Directory {
  readonly path: string;
  readonly stat: BigIntStats;
  readonly ancestors: readonly BigIntStats[];
}

const runtimePaths = new Set([
  AUTH_TOKEN_RELATIVE_PATH, DISCOVERY_RELATIVE_PATH, WRITER_LOCK_RELATIVE_PATH,
  'host/pi-work', 'host/migration.id', 'pi/auth.lock',
]);

function isRuntimePath(name: string): boolean {
  // 按源码中的写入位置排除；pi/auth.json、host/debug.json、仓库身份、SQLite 文件均保留。
  name = name.toLowerCase();
  return runtimePaths.has(name)
    || /^host\/\.(?:auth\.token|discovery\.json)\.[^/]+\.tmp$/.test(name)
    || /^pi\/\.auth-[0-9a-f-]{36}$/.test(name);
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function absolutePath(path: string): string {
  if (!isAbsolute(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part === '.')) {
    throw failure('migration_invalid_path', '迁移路径必须是无 . 或 .. 的绝对路径');
  }
  return normalize(path).replace(/\/$/, '') || '/';
}

function sameInode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameSnapshot(a: BigIntStats, b: BigIntStats): boolean {
  return sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function directory(path: string): Promise<Directory> {
  const ancestors: BigIntStats[] = [];
  let current = '/';
  let stat = await lstat(current, { bigint: true });
  for (const part of path.split('/').filter(Boolean)) {
    ancestors.push(stat);
    current = join(current, part);
    stat = await lstat(current, { bigint: true });
    if (!stat.isDirectory()) throw failure('migration_unsafe_path', '迁移路径包含符号链接或非目录组件');
  }
  return { path, stat, ancestors };
}

async function dataDirectory(path: string): Promise<Directory> {
  const root = absolutePath(path);
  if (root === '/') throw failure('migration_invalid_root', '不能迁移文件系统根目录');
  return directory(root);
}

function inside(root: Directory, candidate: Directory): boolean {
  return sameInode(root.stat, candidate.stat) || candidate.ancestors.some(stat => sameInode(root.stat, stat));
}

async function assertAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw failure('target_exists', '迁移目标已存在');
}

function assertStageOwner(stat: BigIntStats): void {
  const uid = process.getuid?.();
  if (uid === undefined || stat.uid !== BigInt(uid) || (stat.mode & 0o022n) !== 0n) {
    throw new Error('迁移 staging 必须由当前用户独占写入');
  }
}

function utf8Name(raw: Buffer): string {
  const name = raw.toString('utf8');
  if (!raw.equals(Buffer.from(name))) throw new Error('迁移目录包含非 UTF-8 文件名或链接目标');
  return name;
}

function modulesRoot(name: string): string[] | undefined {
  const parts = name.split('/');
  const index = parts.indexOf('node_modules');
  return index >= 0 && index < parts.length - 1 ? parts.slice(0, index + 1) : undefined;
}

function checkDependencyLinks(links: readonly Entry[], entries: readonly Entry[]): void {
  if (links.length === 0) return;
  const indexed = new Map(entries.map(entry => [entry.name, entry]));
  for (const entry of links) {
    const boundary = modulesRoot(entry.name)!;
    const parent = entry.name.split('/').slice(0, -1);
    let pending = entry.linkTarget!.split('/');
    let linksFollowed = 1;
    // 依照路径遍历顺序展开链接，再处理 ..；不能先用 normalize 吞掉越界组件。
    while (pending.length) {
      const part = pending.shift()!;
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parent.length === boundary.length) throw new Error('node_modules 符号链接越界');
        parent.pop();
        continue;
      }
      const next = indexed.get([...parent, part].join('/'));
      if (!next) throw new Error('node_modules 符号链接目标不存在');
      if (next.linkTarget !== undefined) {
        if (++linksFollowed > 32) throw new Error('node_modules 符号链接循环或链过长');
        pending = [...next.linkTarget.split('/'), ...pending];
      } else {
        if (pending.length && !next.stat.isDirectory()) throw new Error('node_modules 符号链接经过非目录');
        parent.push(part);
      }
    }
    if (entry.name.startsWith(`${parent.join('/')}/`)) throw new Error('node_modules 符号链接指向祖先目录');
  }
}

// 调用方须在整个操作期间保持源停写，并独占 staging 及其路径，不与其他迁移并发。
async function listTree(root: Directory, mode: 'source' | 'preflight' | 'staging' = 'source'): Promise<Tree> {
  const staging = mode === 'staging';
  const entries: Entry[] = [];
  const links: Entry[] = [];
  const hardLinks = new Map<bigint, { observed: bigint; expected: bigint }>();
  let bytes = 0n;
  let files = 0;
  if (staging) assertStageOwner(root.stat);
  async function visit(parent: string): Promise<void> {
    const path = join(root.path, parent);
    await access(path, constants.R_OK | constants.X_OK | (staging ? constants.W_OK : 0));
    const children = await readdir(path, { encoding: 'buffer' });
    children.sort(Buffer.compare);
    for (let i = 0; i < children.length; i += 32) {
      const batch = await Promise.all(children.slice(i, i + 32).map(async raw => {
        const child = utf8Name(raw);
        const name = parent ? `${parent}/${child}` : child;
        if (!staging && isRuntimePath(name)) return undefined;
        const path = join(root.path, name);
        const stat = await lstat(path, { bigint: true });
        if (stat.dev !== root.stat.dev) throw new Error('迁移目录包含跨文件系统挂载点');
        if (staging && !stat.isSymbolicLink()) assertStageOwner(stat);
        if (stat.isSymbolicLink()) {
          if (stat.nlink !== 1n || (staging && stat.uid !== BigInt(process.getuid!()))) {
            throw new Error('迁移目录包含非独立或非当前用户所有的符号链接');
          }
          if (!modulesRoot(name)) throw new Error('迁移目录包含非 node_modules 符号链接');
          const linkTarget = utf8Name(await readlink(path, { encoding: 'buffer' }));
          if (!linkTarget || isAbsolute(linkTarget)) throw new Error('node_modules 符号链接必须为相对路径');
          return { name, stat, linkTarget };
        }
        if (!stat.isDirectory() && !stat.isFile()) {
          throw failure('migration_special_file', '迁移目录包含非普通文件');
        }
        if (stat.isFile() && stat.nlink !== 1n && (staging || !modulesRoot(name))) {
          throw new Error('迁移目录包含非受管 node_modules 硬链接');
        }
        if (mode === 'preflight' && stat.isFile()) await access(path, constants.R_OK);
        return { name, stat };
      }));
      for (const entry of batch) {
        if (!entry) continue;
        const { name, stat } = entry;
        entries.push(entry);
        if (stat.isDirectory()) await visit(name);
        else if (stat.isFile()) {
          bytes += stat.size;
          files++;
          if (stat.nlink !== 1n) {
            const group = hardLinks.get(stat.ino) ?? { observed: 0n, expected: stat.nlink };
            group.observed++;
            hardLinks.set(stat.ino, group);
          }
        } else links.push(entry);
      }
    }
  }
  await visit('');
  // 不能把未知或已排除位置的其他硬链接当成内部内容发布。
  for (const { observed, expected } of hardLinks.values()) {
    if (observed !== expected) throw new Error('node_modules 硬链接存在清单外的别名');
  }
  if (!staging) checkDependencyLinks(links, entries);
  if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('迁移文件总字节数超出安全整数范围');
  return { entries, bytes: Number(bytes), files };
}

async function openRegular(path: string, expected: BigIntStats, flags = constants.O_RDONLY): Promise<FileHandle> {
  const fd = await open(path, flags | NO_FOLLOW);
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== expected.nlink || !sameSnapshot(expected, stat)) {
      throw new Error('迁移文件已变化或不是普通文件');
    }
    return fd;
  } catch (error) {
    await fd.close();
    throw error;
  }
}

async function assertUnchanged(fd: FileHandle, expected: BigIntStats): Promise<void> {
  if (!sameSnapshot(expected, await fd.stat({ bigint: true }))) throw new Error('迁移文件在读取期间已变化');
}

export async function scan(root: string): Promise<{ digest: string; bytes: number; files: number }> {
  const source = await dataDirectory(root);
  const { entries, bytes, files } = await listTree(source);
  const manifest = createHash('sha256').update('shiploop-migration-files-v1\n');
  for (const { name, stat, linkTarget } of entries) {
    if (stat.isDirectory()) {
      manifest.update(JSON.stringify(['directory', name]) + '\n');
      continue;
    }
    if (linkTarget !== undefined) {
      manifest.update(JSON.stringify(['symlink', name, linkTarget]) + '\n');
      continue;
    }
    const fd = await openRegular(join(source.path, name), stat);
    try {
      const hash = createHash('sha256');
      for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
      await assertUnchanged(fd, stat);
      manifest.update(JSON.stringify(['file', name, Number(stat.size), ownerExecutable(stat), hash.digest('hex')]) + '\n');
    } finally {
      await fd.close();
    }
  }
  return { digest: manifest.digest('hex'), bytes, files };
}

function roundUp(bytes: bigint, unit: bigint): bigint {
  return ((bytes + unit - 1n) / unit) * unit;
}

async function freeSpace(path: string): Promise<{ block: bigint; available: bigint }> {
  const { bsize, bavail } = await statfs(path, { bigint: true });
  if (bsize <= 0n || bavail < 0n) throw failure('migration_space_unknown', '无法确定迁移可用空间');
  return { block: bsize, available: bsize * bavail };
}

function archiveBudget(entries: Entry[]): bigint {
  // 预留 tar 对齐、PAX 扩展头和不可压缩数据的 gzip 开销，不依赖预期压缩率。
  const tarBytes = entries.reduce((total, { name, stat }) => total + 8192n
    + roundUp(BigInt(Buffer.byteLength(name)) * 4n, BLOCK)
    + (stat.isFile() ? roundUp(stat.size, BLOCK) : 0n), 10240n);
  return tarBytes + tarBytes / 100n + 65536n;
}

/** 只读预检；返回逻辑文件字节和普通文件条目数，不读取文件正文。 */
export async function preflight(source: string, target: string, backupDir?: string): Promise<{ bytes: number; files: number }> {
  const from = await dataDirectory(source);
  const destination = absolutePath(target);
  const parent = await directory(dirname(destination));
  if (inside(from, parent)) throw failure('migration_path_overlap', '迁移目标不能位于源目录内');
  await assertAbsent(destination);
  await access(parent.path, constants.W_OK | constants.X_OK);

  const backup = backupDir === undefined ? undefined : await directory(absolutePath(backupDir));
  if (backup) {
    if (inside(from, backup)) throw failure('migration_path_overlap', '备份目录不能位于源目录内');
    await access(backup.path, constants.W_OK | constants.X_OK);
  }

  const { entries, bytes, files } = await listTree(from, 'preflight');
  const { block, available: targetAvailable } = await freeSpace(parent.path);
  let available = targetAvailable;
  let required = block;
  for (const { stat } of entries) {
    required += block + (stat.isFile() ? roundUp(stat.size, block) : 0n);
  }
  if (backup) {
    const space = await freeSpace(backup.path);
    const backupBytes = roundUp(archiveBudget(entries), space.block) + space.block;
    if (backup.stat.dev === parent.stat.dev) {
      required += backupBytes;
      if (space.available < available) available = space.available;
    } else if (space.available < backupBytes) {
      throw failure('migration_backup_no_space', '备份目录空间不足');
    }
  }
  if (available < required) throw failure('migration_target_no_space', '迁移目标空间不足（包含同卷备份空间）');

  return { bytes, files };
}

function ownerExecutable(stat: BigIntStats): boolean {
  return (stat.mode & 0o100n) !== 0n;
}

async function readExactly(fd: FileHandle, buffer: Buffer, length: number, position: number): Promise<void> {
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await fd.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new Error('迁移文件在读取期间被截断');
    offset += bytesRead;
  }
}

async function writeExactly(fd: FileHandle, buffer: Buffer, length: number, position: number): Promise<void> {
  for (let offset = 0; offset < length;) {
    const { bytesWritten } = await fd.write(buffer, offset, length - offset, position + offset);
    if (bytesWritten === 0) throw new Error('迁移 staging 写入未取得进展');
    offset += bytesWritten;
  }
}

async function copyFile(
  from: string, to: string, stat: BigIntStats, existing: BigIntStats | undefined,
  wanted: Buffer, actual: Buffer, advance: (bytes: number) => void,
): Promise<void> {
  const source = await openRegular(from, stat);
  try {
    const target = existing ? await openRegular(to, existing, constants.O_RDWR)
      : await open(to, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | NO_FOLLOW, 0o600);
    try {
      const size = Number(stat.size);
      const stagedSize = existing?.size ?? 0n;
      for (let pos = 0; pos < size;) {
        const length = Math.min(wanted.length, size - pos);
        await readExactly(source, wanted, length, pos);
        const end = BigInt(pos + length);
        const present = stagedSize >= end ? length : stagedSize > BigInt(pos) ? Number(stagedSize - BigInt(pos)) : 0;
        if (present) await readExactly(target, actual, present, pos);
        const reuse = wanted.subarray(0, present).equals(actual.subarray(0, present)) ? present : 0;
        if (reuse < length) await writeExactly(target, wanted.subarray(reuse), length - reuse, pos + reuse);
        pos += length;
        advance(length);
      }
      await assertUnchanged(source, stat);
      if (stagedSize > stat.size) await target.truncate(size);
      const mode = ownerExecutable(stat) ? 0o700 : 0o600;
      if (((await target.stat()).mode & 0o7777) !== mode) await target.chmod(mode);
      await target.sync();
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

async function syncDirectory(path: string, mode?: number): Promise<void> {
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW);
  try {
    if (mode !== undefined && ((await fd.stat()).mode & 0o7777) !== mode) await fd.chmod(mode);
    await fd.sync();
  } finally {
    await fd.close();
  }
}

/** 进度是本次操作已核对或写入的累计字节（含续传复用的部分），返回后才可发布。 */
export async function copyTree(source: string, staging: string, progress: (bytes: number) => void): Promise<void> {
  const from = await dataDirectory(source);
  const to = await dataDirectory(staging);
  if (inside(from, to) || inside(to, from)) throw new Error('源目录和 staging 不能重叠');
  const { entries } = await listTree(from);
  const expected = new Map(entries.map(entry => [entry.name, entry]));
  const existing = new Map<string, BigIntStats>();
  for (const { name, stat, linkTarget } of (await listTree(to, 'staging')).entries) {
    const entry = expected.get(name);
    if (!entry || entry.stat.isDirectory() !== stat.isDirectory() || entry.linkTarget !== linkTarget) {
      throw new Error('迁移 staging 包含意外条目或类型不匹配');
    }
    existing.set(name, stat);
  }
  const wanted = Buffer.allocUnsafe(128 * 1024);
  const actual = Buffer.allocUnsafe(wanted.length);
  let bytes = 0;
  progress(bytes);
  for (const { name, stat } of entries) {
    const target = join(to.path, name);
    if (stat.isDirectory()) {
      if (!existing.has(name)) await mkdir(target, { mode: 0o700 });
    } else if (stat.isFile()) {
      await copyFile(join(from.path, name), target, stat, existing.get(name), wanted, actual,
        count => progress(bytes += count));
    }
  }
  for (const { name, linkTarget } of entries) {
    if (linkTarget !== undefined && !existing.has(name)) await symlink(linkTarget, join(to.path, name));
  }
  // 子目录先于父目录同步，确保返回前落盘的是完整目录项。
  for (const { name, stat } of entries.reverse()) {
    if (stat.isDirectory()) await syncDirectory(join(to.path, name), 0o700);
  }
  await syncDirectory(to.path);
}

function tarExit(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`迁移 tar 操作失败（${signal ?? code}）`));
    });
  });
}

async function writeTar(source: Directory, entries: Entry[], output: FileHandle): Promise<void> {
  const macOptions = process.platform === 'darwin' ? ['--no-mac-metadata', '--no-fflags'] : [];
  const child = spawn(TAR, ['-czf', '-', '--format=pax', '--no-recursion', '--no-xattrs', '--no-acls',
    ...macOptions, '-C', source.path, '--null', '-T', '-'], {
    env: TAR_ENV, stdio: ['pipe', output.fd, 'ignore'],
  });
  function* names(): Generator<string> {
    for (const { name } of entries) yield `./${name}\0`;
  }
  // 等待管道和子进程都退出，避免失败时清理仍在写入的文件。
  const results = await Promise.allSettled([tarExit(child), pipeline(Readable.from(names()), child.stdin!)]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

async function readArchiveDigest(path: string, expected?: string): Promise<string> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('迁移备份必须是独立的普通文件');
  const fd = await openRegular(path, stat);
  try {
    const hash = createHash('sha256');
    const header = Buffer.alloc(512);
    const tail = Buffer.alloc(1024);
    let size = 0n;
    const hashing = new Transform({ transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    } });
    const tarBlocks = new Writable({ write(chunk: Buffer, _encoding, done) {
      if (size < 512n) chunk.copy(header, Number(size), 0, Math.min(chunk.length, 512 - Number(size)));
      if (chunk.length >= tail.length) chunk.copy(tail, 0, chunk.length - tail.length);
      else {
        tail.copyWithin(0, chunk.length);
        chunk.copy(tail, tail.length - chunk.length);
      }
      size += BigInt(chunk.length);
      done();
    } });
    // 完整消费 gzip，验证 CRC/尾部；tar -t 另外验证目录和成员可读，不实际解包。
    await pipeline(fd.createReadStream({ start: 0, autoClose: false }), hashing, createGunzip(), tarBlocks);
    const digest = hash.digest('hex');
    if (expected !== undefined && digest !== expected) throw new Error('迁移备份 SHA-256 不匹配');
    if (size < 1024n || size % BLOCK !== 0n || tail.some(byte => byte !== 0)
      || (header.toString('ascii', 257, 262) !== 'ustar' && header.some(byte => byte !== 0))) {
      throw new Error('迁移备份 tar 头或结尾不完整');
    }
    // 上面的流使用显式偏移读取；交给 tar 的 fd 仍从第 0 字节开始。
    await tarExit(spawn(TAR, ['-tf', '-'], { env: TAR_ENV, stdio: [fd.fd, 'ignore', 'ignore'] }));
    await assertUnchanged(fd, stat);
    return digest;
  } finally {
    await fd.close();
  }
}

export async function archive(source: string, archivePath: string): Promise<string> {
  const from = await dataDirectory(source);
  const target = absolutePath(archivePath);
  const parent = await directory(dirname(target));
  if (inside(from, parent)) throw new Error('备份文件不能位于源目录内');
  await assertAbsent(target);
  await access(parent.path, constants.W_OK | constants.X_OK);
  const { entries } = await listTree(from);
  const temporary = await mkdtemp(join(parent.path, '.shiploop-migration-archive-'));
  try {
    const packed = join(temporary, 'backup.tar.gz');
    const fd = await open(packed, 'wx', 0o600);
    try {
      await writeTar(from, entries, fd);
      await fd.sync();
    } finally {
      await fd.close();
    }
    const digest = await readArchiveDigest(packed);
    await link(packed, target);
    await syncDirectory(parent.path);
    return digest;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function verifyArchive(archivePath: string, digest: string): Promise<void> {
  if (digest.length !== 64 || /[^0-9a-f]/.test(digest)) throw new Error('迁移备份 SHA-256 格式无效');
  const path = absolutePath(archivePath);
  await directory(dirname(path));
  await readArchiveDigest(path, digest);
}
