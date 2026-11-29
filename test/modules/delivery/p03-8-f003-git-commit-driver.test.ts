import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGitCommitDriver } from '../../../packages/core/src/adapters/fs/git-commit-driver.ts';
import type { CommandProcessPort, CommandProcessRequest, CommandProcessResult } from '../../../packages/core/src/ports/command-process.ts';
import { git } from '../../helpers/git-repo.ts';
import type { WorkspaceContentEntry } from '../../../packages/core/src/ports/workspace-inspector.ts';
import { createTempSandbox } from '../../helpers/temp-sandbox.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });
function fixture(options: { result?: Partial<CommandProcessResult>; output?: string; stderr?: string; confirm?: () => void } = {}) {
  const box = createTempSandbox('shiploop-commit-driver-'); cleanup.push(() => box.cleanup());
  const root = realpathSync(box.path); mkdirSync(join(root, '.git'));
  const requests: CommandProcessRequest[] = [];
  const processIdentity = { launchId: randomUUID(), pid: 123, processGroupId: 123, startTime: 'test-start-identity' };
  const processes: CommandProcessPort = { async start(request, confirm) {
    await confirm(processIdentity); requests.push(request);
    const result: CommandProcessResult = { exitCode: 0, signal: null, reason: null, outputBytes: 0,
      droppedOutputBytes: 0, stop: { confirmed: true }, ...options.result };
    return { identity: processIdentity, output: (async function* () {
      if (options.output) yield { stream: 'stdout' as const, bytes: Buffer.from(options.output) };
      if (options.stderr) yield { stream: 'stderr' as const, bytes: Buffer.from(options.stderr) };
    })(), result: Promise.resolve(result), stopped: Promise.resolve(result.stop),
    query: () => ({ identity: processIdentity, state: 'stopped', bufferedOutputBytes: 0 }),
    cancel: async () => ({ accepted: true }) };
  } };
  const driver = createGitCommitDriver({ processes, confirmProcessIdentity: async identity => {
    options.confirm?.(); return { launchId: identity.launchId };
  } });
  const baseline = { repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: 'repository',
    canonicalPath: root, gitCommonDir: join(root, '.git'), branch: 'main', baseCommit: 'a'.repeat(40) };
  return { driver, baseline, requests };
}

describe('F-003 controlled Git process boundary', () => {
  it('allows slow remote requests one minute while local Git retains thirty seconds', async () => {
    const f = fixture({ output: 'https://example.com/repo.git\n' });
    const session = f.driver.open(f.baseline, () => {});
    await expect(session.remoteHead!('origin', 'main')).rejects.toMatchObject({ reason: 'invalid_git_output' });
    const remote = f.requests.find(request => request.argv.includes('ls-remote'))!;
    expect(remote.timeoutMs).toBe(60_000);
    expect(f.requests.filter(request => !request.argv.includes('ls-remote'))
      .every(request => request.timeoutMs <= 30_000)).toBe(true);
  });
  it.each([
    ['Could not resolve host: private.example', 'dns_failed'],
    ['fatal: unable to access https://secret@example: Recv failure: Connection reset by peer', 'connection_failed'],
    ['fatal: the remote end hung up unexpectedly', 'connection_failed'],
    ['Connection closed by 198.18.0.6 port 443\r\nfatal: Could not read from remote repository.', 'connection_failed'],
    ['kex_exchange_identification: Connection closed by remote host', 'connection_failed'],
    ['ssh_exchange_identification: read: Connection reset by peer', 'connection_failed'],
    ['fatal: unable to access https://example: The requested URL returned error: 503', 'server_unavailable'],
    ['Authentication failed for https://secret@example', 'authentication_failed'],
    ['! [rejected] main -> main (non-fast-forward)', 'remote_rejected'],
    ['fatal: unknown failure', 'git_failed'],
  ])('preserves safe failure classification for %s', async (stderr, reason) => {
    const f = fixture({ result: { exitCode: 128 }, stderr });
    await expect(f.driver.open(f.baseline, () => {}).remoteHead!('origin', 'main'))
      .rejects.toMatchObject({ reason, stopConfirmed: true, exitCode: 128 });
  });
  it('reads an exact common ancestor without changing refs or accepting unrelated histories', async () => {
    const shared = fixture({ output: 'b'.repeat(40) + '\n' });
    expect(await shared.driver.open(shared.baseline, () => {}).mergeBase!('a'.repeat(40), 'c'.repeat(40)))
      .toBe('b'.repeat(40));
    expect(shared.requests[0].argv.slice(-3)).toEqual(['merge-base', 'a'.repeat(40), 'c'.repeat(40)]);
    const unrelated = fixture({ result: { exitCode: 1 } });
    expect(await unrelated.driver.open(unrelated.baseline, () => {}).mergeBase!('a'.repeat(40), 'c'.repeat(40))).toBeNull();
    const invalid = fixture({ output: 'not-a-commit\n' });
    await expect(invalid.driver.open(invalid.baseline, () => {}).mergeBase!('a'.repeat(40), 'c'.repeat(40)))
      .rejects.toMatchObject({ reason: 'invalid_git_output' });
  });
  it('uses argv/stdin, explicit identity and a bounded minimal environment without disabling real hooks', async () => {
    const f = fixture();
    const session = f.driver.open(f.baseline, () => {});
    await session.commit('Message with $(not-a-command)\n', { name: 'User', email: 'user@example.com', confirmed: true });
    const request = f.requests[0];
    expect(request.argv[0]).toBe('/usr/bin/git');
    expect(request.argv.slice(-4)).toEqual(['commit', '--no-gpg-sign', '--cleanup=verbatim', '--file=-']);
    expect(Buffer.from(request.stdin!).toString()).toBe('Message with $(not-a-command)\n');
    expect(request.argv.join(' ')).not.toContain('hooksPath');
    expect(request.environment).toMatchObject({ GIT_AUTHOR_NAME: 'User', GIT_AUTHOR_EMAIL: 'user@example.com',
      GIT_COMMITTER_NAME: 'User', GIT_COMMITTER_EMAIL: 'user@example.com', GIT_LITERAL_PATHSPECS: '1' });
    expect(request.environment).not.toHaveProperty('HOME');
    expect(request.environment).not.toHaveProperty('GIT_INDEX_FILE');
    expect(request.environment).not.toHaveProperty('GIT_DIR');
    expect(request.environment.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(request.timeoutMs).toBeGreaterThan(0); expect(request.timeoutMs).toBeLessThanOrEqual(30_000);
    expect(request.maxOutputBytes).toBe(1024 * 1024);
    expect(request.maxInputBytes).toBe(65_536);
  });

  it('rechecks admission after durable process confirmation yields, before execution is released', async () => {
    let authorized = true;
    const f = fixture({ confirm: () => { authorized = false; } });
    await expect(f.driver.open(f.baseline, () => { if (!authorized) throw new Error('authorization changed'); })
      .commit('message', { name: 'User', email: 'u@example.com', confirmed: true })).rejects.toThrow('authorization changed');
    expect(f.requests).toHaveLength(0);
  });

  it('does not treat exit 0 with an uncertain process group as a known side effect', async () => {
    const f = fixture({ result: { stop: { confirmed: false } } });
    await expect(f.driver.open(f.baseline, () => {}).commit('message', { name: 'User', email: 'u@example.com', confirmed: true }))
      .rejects.toMatchObject({ reason: 'stop_unconfirmed', stopConfirmed: false, exitCode: 0 });
  });

  it('retains a stopped timeout as an observed failure, not success based on its exit code', async () => {
    const f = fixture({ result: { reason: 'timed_out' } });
    expect(await f.driver.open(f.baseline, () => {}).commit('message', { name: 'User', email: 'u@example.com', confirmed: true }))
      .toMatchObject({ reason: 'timed_out', exitCode: 0 });
  });

  it('refuses incomplete output and malformed Git facts instead of fabricating evidence', async () => {
    const f = fixture({ result: { droppedOutputBytes: 1 } });
    await expect(f.driver.open(f.baseline, () => {}).facts()).rejects.toMatchObject({ reason: 'output_limit' });
    const malformed = fixture({ output: 'not-an-oid\n' });
    await expect(malformed.driver.open(malformed.baseline, () => {}).facts()).rejects.toMatchObject({ reason: 'invalid_git_output' });
  });

  it('verifies a repository above 32 MiB twice while still rejecting changed evidence', async () => {
    const f = fixture();
    const root = f.baseline.canonicalPath;
    git(['init', '-q'], root);
    const entries: WorkspaceContentEntry[] = Array.from({ length: 40 }, (_, i) => {
      const body = Buffer.alloc(900 * 1024, i);
      const path = `source-${i}.bin`;
      writeFileSync(join(root, path), body);
      return { path, state: 'present', sizeBytes: body.length,
        digest: createHash('sha256').update(body).digest('hex'), mode: 0o644,
        indexObject: null, indexMode: null, protection: 'tracked' };
    });
    git(['add', '--all'], root);
    const session = createGitCommitDriver({ confirmProcessIdentity: async identity => ({ launchId: identity.launchId }) })
      .open(f.baseline, () => {});
    await expect(session.verifyIndex(entries)).resolves.toBeUndefined();
    await expect(session.verifyIndex(entries)).resolves.toBeUndefined();
    await expect(session.verifyIndex([{ ...entries[0]!, digest: '0'.repeat(64) }]))
      .rejects.toMatchObject({ reason: 'index_source_mismatch' });
  }, 60_000);

  it('batches exact path argv within the existing supervised-process limit', async () => {
    const f = fixture();
    const paths = Array.from({ length: 300 }, (_, index) => `literal-${index}.ts`);
    await f.driver.open(f.baseline, () => {}).stage(paths);
    expect(f.requests).toHaveLength(3);
    expect(f.requests.every(request => request.argv.length <= 256)).toBe(true);
    expect(f.requests.flatMap(request => request.argv.slice(request.argv.indexOf('--') + 1))).toEqual(paths);
  });
});
