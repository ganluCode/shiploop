import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { pushVerifiedCommit } from '../../../../packages/core/src/application/auto-push.ts';
import type { AutoPushRecord, GitPushObservationReceipt } from '../../../../packages/core/src/ports/auto-push.ts';
import { createSimpleGitCommitDriver } from '../../../../packages/core/src/adapters/fs/simple-git/git-commit-driver.ts';
import type { CommandProcessPort, CommandProcessRequest } from '../../../../packages/core/src/ports/command-process.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function fixture(replies: { output?: string; stderr?: string; exitCode?: number; stopped?: boolean }[] = []) {
  const box = createTempSandbox('git-write-'); cleanups.push(() => box.cleanup());
  const root = realpathSync(box.path); mkdirSync(join(root, '.git')); mkdirSync(join(root, 'dir'));
  writeFileSync(join(root, 'file'), 'content');
  const requests: CommandProcessRequest[] = [];
  const identity = { launchId: randomUUID(), pid: 123, processGroupId: 123, startTime: 'test' };
  const processes: CommandProcessPort = { async start(request, confirm) {
    await confirm(identity); requests.push(request);
    const reply = replies.shift() ?? {};
    const result = { exitCode: reply.exitCode ?? 0, signal: null, reason: null, outputBytes: 0, droppedOutputBytes: 0, stop: { confirmed: reply.stopped ?? true } };
    return { identity, output: (async function* () { if (reply.output) yield { stream: 'stdout' as const, bytes: Buffer.from(reply.output) }; if (reply.stderr) yield { stream: 'stderr' as const, bytes: Buffer.from(reply.stderr) }; })(), result: Promise.resolve(result), stopped: Promise.resolve(result.stop),
      query: () => ({ identity, state: 'stopped', bufferedOutputBytes: 0 }), cancel: async () => ({ accepted: true }) };
  } };
  const baseline = { repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: 'repository', canonicalPath: root,
    gitCommonDir: join(root, '.git'), branch: 'main', baseCommit: 'a'.repeat(40) };
  return { root, requests, session: createSimpleGitCommitDriver({ processes, confirmProcessIdentity: async value => ({ launchId: value.launchId }) }).open(baseline, () => {}) };
}

it('rejects directories and traversal before staging any paths', async () => {
  const f = fixture();
  for (const path of ['dir', '.', '../outside', 'dir/../file', '/absolute', '']) {
    await expect(f.session.stage(['file', path])).rejects.toMatchObject({ reason: 'invalid_stage_path' });
  }
  expect(f.requests).toHaveLength(0);
});

it('stages exact existing and deleted paths in bounded batches', async () => {
  const f = fixture();
  const paths = ['file', ...Array.from({ length: 130 }, (_, i) => `deleted-${i}`)];
  await f.session.stage(paths);
  expect(f.requests).toHaveLength(2);
  expect(f.requests.flatMap(request => request.argv.slice(request.argv.indexOf('--') + 1))).toEqual(paths);
  expect(f.requests.every(request => request.argv.length <= 256)).toBe(true);
});

it('passes the confirmed identity and operation message through stdin', async () => {
  const f = fixture();
  const message = 'subject\n\nShipLoop-Operation: op-123\n';
  await f.session.commit(message, { name: 'Alice', email: 'alice@example.com', confirmed: true });
  const request = f.requests[0];
  expect(Buffer.from(request.stdin!).toString()).toBe(message);
  expect(request.environment).toMatchObject({ GIT_AUTHOR_NAME: 'Alice', GIT_COMMITTER_EMAIL: 'alice@example.com', GIT_CONFIG_GLOBAL: '/dev/null' });
  expect(request.argv).toContain('--file=-');
  expect(request.argv.join(' ')).not.toContain('hooksPath');
});

it('checks the remote URL and HEAD and pushes an exact non-force refspec', async () => {
  const sha = 'a'.repeat(40), url = '/tmp/remote.git';
  const f = fixture([{ output: url + '\n' }, {}, { output: url + '\n' }, { output: `${sha}\trefs/heads/main\n` }, {}, { output: sha + '\n' }, { output: url + '\n' }, {}]);
  expect(await f.session.remoteIdentity!('origin')).toMatch(/^[a-f0-9]{64}$/);
  expect(await f.session.remoteHead!('origin', 'main')).toBe(sha);
  await f.session.pushCommit!('origin', 'main', sha);
  const push = f.requests.at(-1)!;
  expect(push.argv.slice(-3)).toEqual(['--', url, `${sha}:refs/heads/main`]);
  expect(push.argv).not.toContain('--force');
});

it('rejects changed remote and changed HEAD without pushing', async () => {
  const sha = 'a'.repeat(40);
  const f = fixture([{ output: '/tmp/one\n' }, {}, { output: '/tmp/two\n' }]);
  await f.session.remoteIdentity!('origin');
  await expect(f.session.remoteHead!('origin', 'main')).rejects.toMatchObject({ reason: 'push_remote_changed' });
  const g = fixture([{}, { output: 'b'.repeat(40) + '\n' }]);
  await expect(g.session.pushCommit!('origin', 'main', sha)).rejects.toMatchObject({ reason: 'push_head_changed' });
  expect(g.requests.some(request => request.argv.includes('push'))).toBe(false);
});

it.each([
  ['Authentication failed', 'authentication_failed'],
  ['Could not resolve host', 'dns_failed'],
  ['[rejected] non-fast-forward', 'remote_rejected'],
  ['Connection refused', 'connection_failed'],
])('preserves remote failure classification for %s', async (stderr, reason) => {
  const sha = 'a'.repeat(40);
  const f = fixture([{}, { output: sha + '\n' }, { output: '/tmp/remote\n' }, { stderr, exitCode: 1 }]);
  await expect(f.session.pushCommit!('origin', 'main', sha)).rejects.toMatchObject({ reason, stopConfirmed: true, exitCode: 1 });
});

it('does not report a push as successful when stop is unknown', async () => {
  const sha = 'a'.repeat(40);
  const f = fixture([{}, { output: sha + '\n' }, { output: '/tmp/remote\n' }, { stopped: false }]);
  await expect(f.session.pushCommit!('origin', 'main', sha)).rejects.toMatchObject({ reason: 'stop_unconfirmed', stopConfirmed: false });
});

it('uses the existing auto-push receipt protocol and avoids a repeat push', async () => {
  const sha = 'a'.repeat(40), url = '/tmp/remote';
  const f = fixture([{ output: url + '\n' }, {}, { output: url + '\n' }, {},
    {}, { output: sha + '\n' }, { output: url + '\n' }, {},
    {}, { output: url + '\n' }, { output: `${sha}\trefs/heads/main\n` }, { output: url + '\n' }]);
  let record: AutoPushRecord | undefined;
  const receipts: GitPushObservationReceipt[] = [];
  const deps = { store: { read: () => record, register: (value: AutoPushRecord) => { record = value; },
    settle: (status: 'succeeded' | 'unknown') => { if (record) record = { ...record, status }; } },
    observations: { record: (value: GitPushObservationReceipt) => { receipts.push(value); }, unresolved: () => undefined } };
  const input = { projectId: 'project', runId: 'run', operationId: 'operation', boundary: 'task' as const,
    branch: 'main', commit: sha, policy: { auto_push: true }, driver: f.session, assertCurrent: () => {} };
  await pushVerifiedCommit(input, deps);
  await pushVerifiedCommit(input, deps);
  expect(record?.status).toBe('succeeded');
  expect(receipts.map(value => [value.operationId, value.commitSha, value.phase])).toEqual([
    ['operation', sha, 'started'], ['operation', sha, 'finished']]);
  expect(f.requests.filter(request => request.argv.includes('push'))).toHaveLength(1);
});
