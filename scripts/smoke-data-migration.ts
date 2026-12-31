import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));
const home = realpathSync(mkdtempSync(join(tmpdir(), 'shiploop-migration-test-')));
const source = join(home, 'Library/Application Support/shiploop');
const volume = process.argv[2] ? mkdtempSync(join(realpathSync(process.argv[2]), '.shiploop-test-')) : home;
const target = join(volume, 'new root');
const backup = join(volume, 'backup');
const env = { HOME: home, PATH: process.env.PATH, TMPDIR: home };
function run(...args: string[]) {
  try {
    return JSON.parse(
      execFileSync(process.execPath, [cli, ...args, '--json'], {
        env,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 60000,
      }),
    ).result;
  } catch (error) {
    throw Error(args.join(' ') + ' ' + (error as { stdout: string }).stdout);
  }
}

async function waitForMigration(id: string, expected = 'completed') {
  for (let i = 0; i < 60; i++) {
    const result = run('data', 'migrate-status');
    assert.equal(result.id, id);
    if (result.stage === expected && !result.pid) return result;
    if (['failed', 'rollback_required', 'cancelled'].includes(result.stage))
      throw Error(JSON.stringify(result));
    await delay(250);
  }
  throw Error('worker_timeout');
}

try {
  mkdirSync(backup);
  assert.equal(run('data', 'root').dataRoot, source);
  run('host', 'start', '--data-root', source);
  const repo = join(home, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' });
  git('init');
  git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.org', 'commit', '--allow-empty', '-m', 'init');
  const project = run('project', 'register', repo, '--name', 'Migration smoke').result.project.id;
  const tree = join('projects', project, 'integrations', 'f'.repeat(64));
  git('worktree', 'add', '--detach', join(source, tree), 'HEAD');
  writeFileSync(join(source, 'fixture.txt'), 'preserve');
  const options = ['--to', target, '--backup-dir', backup];
  assert.throws(() => run('data', 'migrate-preview', '--to', backup));
  const plan = run('data', 'migrate-preview', ...options);
  assert.equal(plan.worktreeCount, 1);
  assert.throws(() => run('data', 'migrate', ...options, '--preview-digest', 'invalid'));
  const start = () => run('data', 'migrate', ...options, '--preview-digest', plan.previewDigest);
  const cancelled = start();
  run('data', 'migrate-cancel', '--migration-id', cancelled.id);
  await waitForMigration(cancelled.id, 'cancelled');
  assert.equal(run('host', 'status').lifecycleState, 'ready');
  assert.ok(!existsSync(target));
  const started = start();
  // Only terminate the isolated worker started above, never the Host.
  const command = execFileSync('/bin/ps', ['-p', String(started.pid), '-o', 'command='], {
    encoding: 'utf8',
  });
  assert.ok(command.includes('data _worker --migration-id ' + started.id));
  process.kill(started.pid, 'SIGKILL');
  await delay(250);
  assert.equal(run('data', 'migrate-status').error, 'worker_interrupted');
  run('data', 'migrate-resume', '--migration-id', started.id);
  const done = await waitForMigration(started.id);
  assert.ok(done.canCleanup && existsSync(done.backupPath));
  assert.equal(run('data', 'root').dataRoot, target);
  assert.ok(git('worktree', 'list', '--porcelain').includes(join(target, tree)));
  assert.equal(run('host', 'status', '--data-root', source).lifecycleState, 'ready');
  assert.equal(readFileSync(join(target, 'fixture.txt'), 'utf8'), 'preserve');
  const cleanup = ['data', 'migrate-cleanup', '--migration-id', done.id];
  writeFileSync(join(source, 'new.txt'), 'unexpected');
  assert.throws(() => run(...cleanup));
  rmSync(join(source, 'new.txt'));
  run(...cleanup);
  assert.ok(!existsSync(source));
  run('host', 'stop');
  renameSync(target, target + '.offline');
  assert.throws(() => run('host', 'start'));
  assert.ok(!existsSync(source) && !existsSync(target));
  renameSync(target + '.offline', target);
  run('host', 'start');
  const second = join(home, 'second');
  const next = run('data', 'migrate-preview', '--to', second);
  const after = await waitForMigration(
    run('data', 'migrate', '--to', second, '--preview-digest', next.previewDigest).id,
  );
  assert.equal(after.canCleanup, false);
  assert.ok(git('worktree', 'list', '--porcelain').includes(join(second, tree)));
  assert.throws(() => run('data', 'migrate-cleanup', '--migration-id', after.id));
  assert.equal(run('data', 'root', '--data-root', source).dataRoot, second);
  assert.ok(existsSync(target));
  run('host', 'stop');
  console.log('data migration smoke passed');
} finally {
  for (const root of [source, target, join(home, 'second')]) {
    if (existsSync(join(root, 'host/discovery.json'))) run('host', 'stop', '--data-root', root);
  }
  rmSync(home, { recursive: true, force: true });
  if (volume !== home) rmSync(volume, { recursive: true });
}
