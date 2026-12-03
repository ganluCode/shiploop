/** Git ignore alone does not make arbitrary local files disposable. */
const GENERATED_DIRECTORIES = new Set(['dist', 'out', 'coverage', 'playwright-report', 'test-results']);

export function isRegenerableWorkspacePath(path: string, trackedPaths: ReadonlySet<string> = new Set()): boolean {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return false;
  if (GENERATED_DIRECTORIES.has(parts[0]) || parts.at(-1) === '.DS_Store') return true;
  // Package outputs inherit the same policy only when their manifest belongs to Git-tracked source.
  // Never generalize this to any directory named dist, or to an unknown package.
  return parts.length >= 3 && parts[0] === 'packages'
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[1])
    && GENERATED_DIRECTORIES.has(parts[2])
    && trackedPaths.has(`packages/${parts[1]}/package.json`);
}
