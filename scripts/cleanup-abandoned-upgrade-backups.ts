/** Offline maintenance: only abandoned upgrade staging/snapshots, never ready
 * packages or live artifacts. The normal Host writer lock excludes backup writers.
 * Dry run by default; --apply is an explicit deletion request.
 */
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export function abandonedUpgradePaths(root: string, schemaVersion: number, now = Date.now()): string[] {
  const candidates: string[] = [];
  const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
  for (const area of ['backups', 'backup-snapshots']) {
    const directory = join(root, area);
    if (!existsSync(directory)) continue;
    if (lstatSync(directory).isSymbolicLink() || realpathSync(directory) !== directory) throw new Error('unsafe_backup_root');
    const pattern = area === 'backups'
      ? new RegExp(`^\\.upgrade-v(\\d+)-${uuid}\\.${uuid}\\.staging$`)
      : new RegExp(`^upgrade-v(\\d+)-${uuid}$`);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const match = entry.name.match(pattern);
      if (!match || !entry.isDirectory() || Number(match[1]) >= schemaVersion) continue;
      const path = join(directory, entry.name), stat = lstatSync(path);
      if (stat.isSymbolicLink() || now - stat.mtimeMs < 3600000) continue;
      // A published manifest is never treated as a failed temporary package.
      if (existsSync(join(path, 'manifest.json'))) continue;
      candidates.push(path);
    }
  }
  return candidates.sort();
}

async function main() {
  const args = process.argv.slice(2);
  const rootArg = args.indexOf('--data-root');
  if (rootArg < 0 || !args[rootArg + 1] || args.some((arg, i) => i !== rootArg + 1 && !['--data-root', '--apply'].includes(arg))) {
    throw new Error('usage: node scripts/cleanup-abandoned-upgrade-backups.ts --data-root <path> [--apply]');
  }
  const root = realpathSync(args[rootArg + 1]!);
  const { acquireWriterLock } = await import('../packages/host/dist/locking/writer-lock.js');
  const lock = await acquireWriterLock({ canonicalRoot: root, timeoutMs: 0 });
  try {
    const database = new DatabaseSync(join(root, 'core.sqlite'), { readOnly: true });
    let schema: number;
    try {
      if (database.prepare("SELECT 1 FROM runs WHERE status NOT IN ('paused','succeeded','failed','cancelled') LIMIT 1").get()
        || database.prepare("SELECT 1 FROM attempts WHERE status NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1").get()) {
        throw new Error('execution_active');
      }
      schema = Number(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()!.version);
      if (!Number.isSafeInteger(schema) || schema < 1) throw new Error('schema_unknown');
    } finally { database.close(); }
    const paths = abandonedUpgradePaths(root, schema);
    console.log(JSON.stringify({ mode: args.includes('--apply') ? 'apply' : 'dry-run', schemaVersion: schema, paths }));
    if (args.includes('--apply')) for (const path of paths) {
      console.log(JSON.stringify({ deleting: path }));
      await rm(path, { recursive: true });
      console.log(JSON.stringify({ deleted: path }));
    }
  } finally { lock.releaseAfterWritesClosed(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
