import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

export interface EvidenceArtifact {
  readonly observation: string;
  readonly path: string;
  readonly sha256: string;
}

/** Checks stored evidence bytes, not the truth of the observations they describe. */
export function verifyEvidenceArtifacts(root: string, required: readonly string[], artifacts: readonly EvidenceArtifact[], sentinels: readonly string[]): string[] {
  const errors: string[] = [];
  const counts = new Map<string, number>();
  let canonicalRoot: string;
  try { canonicalRoot = realpathSync(root); } catch { return ['invalid_root']; }
  for (const item of artifacts) {
    counts.set(item.observation, (counts.get(item.observation) ?? 0) + 1);
    const label = item.observation;
    const parts = item.path.split(/[\\/]/);
    if (isAbsolute(item.path) || parts.some(part => !part || part === '.' || part === '..')) { errors.push(`path:${label}`); continue; }
    const path = join(canonicalRoot, ...parts);
    try {
      let current = canonicalRoot;
      for (const part of parts) {
        current = join(current, part);
        if (lstatSync(current).isSymbolicLink()) throw new Error('symlink');
      }
      const actual = realpathSync(path), rel = relative(canonicalRoot, actual);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('outside');
    } catch (error) {
      errors.push(`${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing_file' : 'path'}:${label}`); continue;
    }
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 4 * 1024 * 1024) { errors.push(`size:${label}`); continue; }
      if (info.size === 0) { errors.push(`empty:${label}`); continue; }
      const bytes = readFileSync(fd);
      if (!/^[0-9a-f]{64}$/.test(item.sha256) || createHash('sha256').update(bytes).digest('hex') !== item.sha256) errors.push(`digest:${label}`);
      if (sentinels.some(value => value.length > 0 && bytes.includes(Buffer.from(value)))) errors.push(`sensitive:${label}`);
    } catch { errors.push(`unreadable:${label}`); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  for (const observation of required) {
    const count = counts.get(observation) ?? 0;
    if (!count) errors.push(`missing:${observation}`);
    if (count > 1) errors.push(`duplicate:${observation}`);
  }
  return errors;
}
