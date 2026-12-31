import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { HostProtocolError } from '../contract/index.js';

export function controlDir(home = homedir()) {
  return join(home, '.shiploop-migration');
}

export function ensureControlDir() {
  const dir = controlDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error('unsafe_control_directory');
  return dir;
}

export function readControl<T>(name: string, home = homedir()): T | undefined {
  try {
    return JSON.parse(readFileSync(join(controlDir(home), name), 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export function writeControl(name: string, data: unknown) {
  const dir = ensureControlDir();
  const tmp = join(dir, randomUUID());
  writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(tmp, join(dir, name));
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface RootBinding {
  aliases: string[];
  target: string;
  marker: string;
}
export function bindings(home = homedir()) {
  const records = readControl<RootBinding[]>('roots.json', home) ?? [];
  if (!Array.isArray(records)) throw Error('invalid_root_registry');
  return records;
}

export function resolveMigratedRoot(path: string, home = homedir()) {
  if (!isAbsolute(path)) return path;
  const key = resolve(path);
  try {
    const entry = bindings(home).find((r) => r.aliases.includes(key) || r.target === key);
    if (!entry) return path;
    if (
      realpathSync(entry.target) === entry.target &&
      lstatSync(join(entry.target, 'core.sqlite')).isFile() &&
      readFileSync(join(entry.target, 'host', 'migration.id'), 'utf8') === entry.marker
    )
      return entry.target;
  } catch {
    // Never fall through to createIfMissing when the target volume or registry is unavailable.
  }
  throw new HostProtocolError(
    'host_not_found',
    'host.discovery',
    '迁移数据目录不可用，请检查磁盘挂载及目录身份',
    { details: { reason: 'data_root_unavailable' } },
  );
}

export function migrationBlocksWrites(root: string) {
  const gate = readControl<{ roots: string[] }>('gate.json');
  return gate?.roots.includes(root) ?? false;
}

export function assertMigrationStartAllowed(root: string) {
  const gate = readControl<{ roots: string[] }>('gate.json');
  if (gate?.roots[0] === root) {
    throw new HostProtocolError('not_ready', 'host.discovery', '迁移尚未完成，请查询 data migrate-status', {
      details: { reason: 'data_migration_active' },
    });
  }
}
