import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

/** These are declared external inputs, not files this Task is expected to create. */
export async function inspectInputPrerequisites(root: string, paths: readonly string[]): Promise<readonly {
  path: string; reason: 'input_prerequisite_missing' | 'input_prerequisite_symlink' | 'input_prerequisite_unavailable';
}[]> {
  const issues: { path: string; reason: 'input_prerequisite_missing' | 'input_prerequisite_symlink' | 'input_prerequisite_unavailable' }[] = [];
  for (const path of paths) {
    if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') || /[\x00-\x1f\x7f]/.test(path)) {
      throw new TypeError('Invalid input prerequisite path');
    }
    let current = root;
    try {
      const segments = path.split('/');
      const rootStat = await lstat(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        issues.push({ path, reason: 'input_prerequisite_symlink' });
        continue;
      }
      for (const [index, part] of segments.entries()) {
        current = join(current, part);
        const stat = await lstat(current);
        if (stat.isSymbolicLink()) { issues.push({ path, reason: 'input_prerequisite_symlink' }); break; }
        if (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
          issues.push({ path, reason: 'input_prerequisite_unavailable' }); break;
        }
      }
    } catch (error) {
      issues.push({ path, reason: (error as { code?: string }).code === 'ENOENT'
        ? 'input_prerequisite_missing' : 'input_prerequisite_unavailable' });
    }
  }
  return issues;
}
