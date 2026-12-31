import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function isManagedWorktree(path: string): boolean {
  return /^projects\/[a-f0-9-]{36}\/(integrations\/[0-9a-f]{64}|planning\/[a-f0-9-]{36})$/.test(path);
}

export interface WorktreeLocation {
  path: string;
  common: string;
  registration: string;
}

function pointer(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 16384 || stat.nlink !== 1 || stat.uid !== process.getuid?.())
    throw Error('unsafe_git_pointer');
  return readFileSync(file, 'utf8').replace(/\n$/, '');
}

function validate(root: string, link: WorktreeLocation) {
  const { common, registration, path } = link;
  const tree = join(root, path);
  if (
    !isManagedWorktree(path) ||
    realpathSync(tree) !== tree ||
    realpathSync(common) !== common ||
    realpathSync(registration) !== registration ||
    dirname(registration) !== join(common, 'worktrees') ||
    pointer(join(tree, '.git')) !== 'gitdir: ' + registration ||
    pointer(join(registration, 'commondir')) !== '../..' ||
    lstatSync(join(registration, 'locked'), { throwIfNoEntry: false }) ||
    lstatSync(join(registration, 'index.lock'), { throwIfNoEntry: false })
  ) {
    throw Error('migration_git_registration: Git 工作树已锁定或登记异常，请先核对工作树。');
  }
}

export function inspectWorktrees(root: string): WorktreeLocation[] {
  const db = new DatabaseSync(join(root, 'core.sqlite'), { readOnly: true });
  const links: WorktreeLocation[] = [];
  try {
    const rows = db
      .prepare(
        'SELECT p.id,b.git_common_dir AS common FROM projects p JOIN repository_bindings b ON p.repository_binding_id=b.id',
      )
      .all();
    const registered = new Set<string>();
    for (const row of rows) {
      const common = String(row.common);
      registered.add(String(row.id));
      for (const kind of ['integrations', 'planning']) {
        const dir = join(root, 'projects', String(row.id), kind);
        if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
        if (realpathSync(dir) !== dir) throw Error('unsafe_git_directory');
        for (const name of readdirSync(dir)) {
          const path = relative(root, join(dir, name));
          if (!isManagedWorktree(path)) continue;
          const file = join(root, path, '.git');
          if (!lstatSync(file, { throwIfNoEntry: false })) continue;
          const registration = pointer(file).slice('gitdir: '.length);
          const link = { common, registration, path };
          validate(root, link);
          if (pointer(join(registration, 'gitdir')) !== file) throw Error('git_pointer_changed');
          links.push(link);
        }
      }
    }
    const projects = join(root, 'projects');
    if (lstatSync(projects, { throwIfNoEntry: false }))
      for (const id of readdirSync(projects)) {
        if (registered.has(id)) continue;
        for (const kind of ['integrations', 'planning']) {
          const dir = join(projects, id, kind);
          if (
            lstatSync(dir, { throwIfNoEntry: false }) &&
            readdirSync(dir).some((name) => lstatSync(join(dir, name, '.git'), { throwIfNoEntry: false }))
          )
            throw Error('unbound_git_worktree');
        }
      }
    return links;
  } finally {
    db.close();
  }
}

// Git owns the reciprocal pointer. Revalidate both ends before each forward or compensating operation.
export function repairWorktrees(links: WorktreeLocation[], from: string, to: string) {
  for (const link of links) {
    validate(from, link);
    validate(to, link);
    const back = join(link.registration, 'gitdir');
    const next = join(to, link.path, '.git');
    if (pointer(back) === next) continue;
    if (pointer(back) !== join(from, link.path, '.git')) throw Error('git_pointer_changed');
    execFileSync('/usr/bin/git', ['--git-dir=' + link.common, 'worktree', 'repair', join(to, link.path)], {
      cwd: dirname(link.common),
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: 'ignore',
      timeout: 30000,
    });
    if (pointer(back) !== next) throw Error('git_repair_failed');
  }
}
