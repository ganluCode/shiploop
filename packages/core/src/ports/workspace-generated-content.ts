/** Git ignore alone does not make arbitrary local files disposable. */
export function isRegenerableWorkspacePath(path: string): boolean {
  const parts=path.split('/');
  if(parts.some(part=>!part||part==='.'||part==='..'))return false;
  return ['dist','out','coverage','playwright-report','test-results'].includes(parts[0])
    || parts.at(-1)==='.DS_Store';
}
