import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createSqliteBackup } from './backup.js';
import type { SqliteStorageSession } from './session.js';

async function hash(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

/** Candidate only. The caller must verify all package contents again before migration. */
export async function findMatchingUpgradeBackup(session: SqliteStorageSession, dataRoot: string, fromVersion: number): Promise<string | undefined> {
  const root = join(dataRoot, 'backups');
  if (!existsSync(root)) return undefined;
  const pattern = new RegExp(`^upgrade-v${fromVersion}-[a-f0-9-]{36}$`);
  const candidates = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && pattern.test(entry.name))
    .map(entry => join(root, entry.name)).sort((a, b) => lstatSync(b).mtimeMs - lstatSync(a).mtimeMs).slice(0, 3);
  if (!candidates.length) return undefined;
  const id = `upgrade-recheck-${randomUUID()}`;
  const snapshot = await createSqliteBackup(session, { dataRoot, operationId: id, relativePath: `backup-snapshots/${id}/${id}.db` });
  try {
    const expected = await hash(snapshot.backupPath), bytes = lstatSync(snapshot.backupPath).size;
    for (const candidate of candidates) {
      const database = join(candidate, 'core.sqlite');
      if (!existsSync(database) || !existsSync(join(candidate, 'manifest.json'))) continue;
      const stat = lstatSync(database);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== bytes) continue;
      if (await hash(database) === expected) return candidate;
    }
    return undefined;
  } finally { await rm(dirname(snapshot.backupPath), { recursive: true, force: true }); }
}
