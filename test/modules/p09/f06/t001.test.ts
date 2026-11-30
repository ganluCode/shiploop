import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSimpleGitCommitDriver } from '../../../../packages/core/src/adapters/fs/simple-git/git-commit-driver.ts';
import { createGitCommitDriver } from '../../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import { CommandProcessError } from '../../../../packages/core/src/ports/command-process.ts';
import type { CommandProcessIdentity, CommandProcessPort, CommandProcessRequest, CommandProcessResult } from '../../../../packages/core/src/ports/command-process.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const author = { name: 'Confirmed User', email: 'user@example.com', confirmed: true as const };
function fixture(input: { result?: Partial<CommandProcessResult>; stopped?: boolean; stderr?: string;
  startError?: Error; resultError?: boolean; outputError?: boolean; confirm?: () => void } = {}) {
  const box = createTempSandbox('shiploop-simple-git-'); cleanups.push(() => box.cleanup());
  const root = realpathSync(box.path); mkdirSync(join(root, '.git'));
  const baseline = { repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: 'repository',
    canonicalPath: root, gitCommonDir: join(root, '.git'), branch: 'main', baseCommit: 'a'.repeat(40) };
  const requests: CommandProcessRequest[] = [];
  let cancelled = 0;
  const identity = { launchId: randomUUID(), pid: 123, processGroupId: 123, startTime: 'test-start' };
  const processes: CommandProcessPort = { async start(request, confirm, signal) {
    if (input.startError) throw input.startError;
    await confirm(identity);
    requests.push(request);
    const result: CommandProcessResult = { exitCode: 0, signal: null, reason: signal?.aborted ? 'cancelled' : null,
      outputBytes: 41, droppedOutputBytes: 0, stop: { confirmed: true }, ...input.result };
    return { identity, output: (async function* () {
      if (input.outputError) throw new Error('secret output diagnostic');
      yield { stream: 'stdout' as const, bytes: Buffer.from('a'.repeat(40) + '\n') };
      if (input.stderr) yield { stream: 'stderr' as const, bytes: Buffer.from(input.stderr) };
    })(), result: input.resultError ? Promise.reject(new Error('secret result diagnostic')) : Promise.resolve(result),
    stopped: Promise.resolve({ confirmed: input.stopped ?? result.stop.confirmed }),
    query: () => ({ identity, state: 'stopped', bufferedOutputBytes: 0 }),
    cancel: async () => { cancelled++; return { accepted: true }; } };
  } };
  const observations: unknown[] = [];
  const controller = new AbortController();
  const options = { processes, signal: controller.signal, confirmProcessIdentity: async (value: CommandProcessIdentity) => {
    input.confirm?.(); return { launchId: value.launchId };
  }, observeStop: (value: unknown) => observations.push(value) };
  return { root, baseline, requests, options, observations, controller, cancelled: () => cancelled,
    driver: createSimpleGitCommitDriver(options) };
}

describe('F-001 trusted simple-git foundation', () => {
  it('pins the production dependency and preserves the supported engines', () => {
    const core = JSON.parse(readFileSync('packages/core/package.json', 'utf8'));
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    expect(core.dependencies['simple-git']).toBe('3.30.0');
    expect(lock.packages['packages/core'].dependencies['simple-git']).toBe('3.30.0');
    expect(lock.packages['node_modules/simple-git'].version).toBe('3.30.0');
    expect(core.engines.node).toBe('^22.19.0 || ^24.14.1 || ^26.7.0');
  });
  it('uses the supervised port with exact argv/stdin, confirmed identity and bounded isolated environment', async () => {
    const f = fixture();
    await f.driver.open(f.baseline, () => {}).commit('Literal $(message)\n', author);
    expect(f.requests).toHaveLength(1);
    const request = f.requests[0];
    expect(request.argv[0]).toBe('/usr/bin/git');
    expect(request.argv.slice(-4)).toEqual(['commit', '--no-gpg-sign', '--cleanup=verbatim', '--file=-']);
    expect(request.argv.join(' ')).not.toContain('hooksPath');
    expect(Buffer.from(request.stdin!).toString()).toBe('Literal $(message)\n');
    expect(request.cwd).toBe(f.baseline.canonicalPath);
    expect(request.environment).toMatchObject({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: author.name, GIT_COMMITTER_EMAIL: author.email });
    for (const key of ['HOME', 'GIT_DIR', 'GIT_INDEX_FILE', 'SSH_AUTH_SOCK']) expect(request.environment).not.toHaveProperty(key);
    expect(request.timeoutMs).toBeGreaterThan(0); expect(request.timeoutMs).toBeLessThanOrEqual(30_000);
    expect(request.maxInputBytes).toBe(65_536); expect(request.maxOutputBytes).toBe(1024 * 1024);
  });
  it('rejects a common directory unrelated to the checkout on every invocation', async () => {
    const f = fixture(); mkdirSync(join(f.root, 'other'));
    const session = f.driver.open(f.baseline, () => {});
    await session.tree();
    renameSync(join(f.root, '.git'), join(f.root, 'old-git'));
    writeFileSync(join(f.root, '.git'), `gitdir: ${join(f.root, 'other')}\n`);
    await expect(session.tree()).rejects.toMatchObject({ reason: 'path_changed', stopConfirmed: true });
    expect(f.requests).toHaveLength(1);
  });
  it('supports linked worktree common-dir resolution and rejects swapped pointers', async () => {
    const f = fixture(); const linked = join(f.root, 'linked'); mkdirSync(linked);
    const metadata = join(f.root, '.git', 'worktrees', 'linked'); mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'commondir'), '../..\n');
    writeFileSync(join(linked, '.git'), `gitdir: ${metadata}\n`);
    const session = f.driver.open({ ...f.baseline, canonicalPath: linked }, () => {});
    await session.tree();
    writeFileSync(join(metadata, 'commondir'), '../../worktrees\n');
    await expect(session.tree()).rejects.toMatchObject({ reason: 'path_changed' });
  });
  it('rejects a canonical path redirected through a symlink', async () => {
    const f = fixture(); const session = f.driver.open(f.baseline, () => {});
    mkdirSync(join(f.root, 'redirect'));
    renameSync(join(f.root, '.git'), join(f.root, 'redirect', '.git'));
    symlinkSync(join(f.root, 'redirect', '.git'), join(f.root, '.git'));
    await expect(session.tree()).rejects.toMatchObject({ reason: 'path_changed' });
    expect(f.requests).toHaveLength(0);
  });
  it('rechecks repository identity after process confirmation yields', async () => {
    const f = fixture({ confirm: () => { renameSync(join(f.root, '.git'), join(f.root, 'old')); mkdirSync(join(f.root, '.git')); } });
    await expect(f.driver.open(f.baseline, () => {}).tree()).rejects.toMatchObject({ reason: 'path_changed' });
    expect(f.requests).toHaveLength(0);
  });
  it('rejects unconfirmed identity before any process or staging', async () => {
    const f = fixture();
    await expect(f.driver.open(f.baseline, () => {}).commit('message', { ...author, confirmed: false } as never))
      .rejects.toMatchObject({ reason: 'invalid_git_identity' });
    expect(f.requests).toHaveLength(0);
  });
  it.each([
    [{ stop: { confirmed: false } }, 'stop_unconfirmed', false],
    [{ droppedOutputBytes: 1 }, 'output_limit', true],
    [{ reason: 'timed_out' }, 'timed_out', true],
    [{ reason: 'output_overflow' }, 'output_overflow', true],
    [{ reason: 'supervisor_lost' }, 'supervisor_lost', true],
    [{ signal: 'SIGTERM' }, 'git_signal', true],
    [{ exitCode: null }, 'supervisor_lost', true],
  ] as const)('never accepts abnormal exit-zero results: %j', async (result, reason, stopConfirmed) => {
    const f = fixture({ result });
    await expect(f.driver.open(f.baseline, () => {}).tree()).rejects.toMatchObject({ reason, stopConfirmed });
  });
  it('requires independent stop confirmation and forwards cancellation', async () => {
    const f = fixture({ stopped: false });
    await expect(f.driver.open(f.baseline, () => {}).tree()).rejects.toMatchObject({ reason: 'stop_unconfirmed', stopConfirmed: false });
    const aborted = fixture(); aborted.controller.abort();
    await expect(aborted.driver.open(aborted.baseline, () => {}).tree()).rejects.toMatchObject({ reason: 'cancelled' });
  });
  it('maps rejected results and output failures without leaking diagnostics', async () => {
    const f = fixture({ resultError: true });
    await expect(f.driver.open(f.baseline, () => {}).tree()).rejects.toMatchObject({ reason: 'stop_unconfirmed', stopConfirmed: false });
    expect(f.cancelled()).toBe(1);
    expect(f.observations).toContainEqual({ stopConfirmed: false, exitCode: null, signal: null, reason: 'supervisor_lost' });
    const output = fixture({ outputError: true });
    await expect(output.driver.open(output.baseline, () => {}).tree()).rejects.toMatchObject({ reason: 'git_output_failed', stopConfirmed: true });
    expect(output.cancelled()).toBe(1);
  });
  it('maps startup failure and preserves unknown stop evidence', async () => {
    const f = fixture({ startError: new CommandProcessError('stop_unconfirmed') });
    await expect(f.driver.open(f.baseline, () => {}).tree()).rejects.toMatchObject({ reason: 'stop_unconfirmed', stopConfirmed: false });
    expect(f.observations).toContainEqual({ stopConfirmed: false, exitCode: null, signal: null, reason: 'stop_unconfirmed' });
  });
  it.each([
    ['Authentication failed for https://user:secret@example.com/repo', 'authentication_failed'],
    ['Could not resolve host: private.example', 'dns_failed'],
    ['! [rejected] main -> main (non-fast-forward)', 'remote_rejected'],
  ])('keeps safe structured error classification: %s', async (stderr, reason) => {
    const f = fixture({ result: { exitCode: 128 }, stderr });
    const error = await f.driver.open(f.baseline, () => {}).tree().catch(error => error);
    expect(error).toMatchObject({ name: 'GitCommitProcessError', reason, stopConfirmed: true, exitCode: 128 });
    expect(error.message).not.toContain('secret'); expect(error.message).not.toContain('example');
  });
  it('fails closed when the pinned simple-git dispatcher contract changes', async () => {
    const f = fixture();
    const probe = simpleGit({ baseDir: f.root });
    const raw = vi.spyOn(Object.getPrototypeOf(probe), 'raw').mockImplementation(() => Promise.resolve(''));
    try {
      await expect(f.driver.open(f.baseline, () => {}).tree()).rejects.toMatchObject({ reason: 'simple_git_api_changed' });
      expect(raw).toHaveBeenCalledOnce();
      expect(f.requests).toHaveLength(0);
    } finally { raw.mockRestore(); }
  });
  it('does not expose raw execution or simple-git configuration to callers', async () => {
    const f = fixture();
    const driver = createSimpleGitCommitDriver({ ...f.options,
      ...{ argv: ['/bin/false'], cwd: '/untrusted', environment: { HOME: '/untrusted' }, config: ['user.name=Untrusted'] } });
    const session = driver.open(f.baseline, () => {});
    for (const key of ['raw', 'env', 'cwd', 'customBinary', 'addConfig']) expect(session).not.toHaveProperty(key);
    await session.tree();
    expect(f.requests[0].argv[0]).toBe('/usr/bin/git');
    expect(f.requests[0].cwd).toBe(f.root);
    expect(f.requests[0].environment).not.toHaveProperty('HOME');
    expect(f.requests[0].argv).not.toContain('user.name=Untrusted');
  });
  it('leaves the existing implementation usable without selecting simple-git', async () => {
    const f = fixture();
    expect(await createGitCommitDriver(f.options).open(f.baseline, () => {}).tree()).toBe('a'.repeat(40));
    expect(f.requests).toHaveLength(1);
  });
});
