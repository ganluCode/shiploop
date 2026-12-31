import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { inspectWorktrees, repairWorktrees } from '../../../packages/host/src/storage/migration-git.js';

it('repairs and rolls back a registered integration tree while preserving the old copy', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'shiploop-git-migration-')));
  const source = join(dir, 'source');
  const target = join(dir, 'next root');
  const repo = join(dir, 'repository');
  const project = '12345678-1234-4234-9234-123456789012';
  const path = join('projects', project, 'integrations', 'a'.repeat(64));
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, {
      cwd: repo,
      stdio: 'pipe',
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: dir },
    });
  try {
    mkdirSync(repo);
    git('init');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'init');
    git('worktree', 'add', '--detach', join(source, path), 'HEAD');
    const db = new DatabaseSync(join(source, 'core.sqlite'));
    db.exec(
      'CREATE TABLE projects(id,repository_binding_id);CREATE TABLE repository_bindings(id,git_common_dir);',
    );
    db.prepare('INSERT INTO projects VALUES(?,1)').run(project);
    db.prepare('INSERT INTO repository_bindings VALUES(1,?)').run(join(repo, '.git'));
    db.close();
    const links = inspectWorktrees(source);
    expect(links).toHaveLength(1);
    cpSync(source, target, { recursive: true });
    const pointer = join(links[0]!.registration, 'gitdir');
    repairWorktrees(links, source, target);
    expect(readFileSync(pointer, 'utf8').trim()).toBe(join(target, path, '.git'));
    repairWorktrees(links, target, source);
    expect(readFileSync(pointer, 'utf8').trim()).toBe(join(source, path, '.git'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
