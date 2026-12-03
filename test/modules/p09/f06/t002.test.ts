import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSimpleGitCommitDriver } from '../../../../packages/core/src/adapters/fs/simple-git/git-commit-driver.ts';
import type { CommandProcessPort, CommandProcessRequest, CommandProcessResult } from '../../../../packages/core/src/ports/command-process.ts';
import { createTempSandbox } from '../../../helpers/temp-sandbox.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function fixture(replies: { output?: Uint8Array | string; exitCode?: number; reason?: CommandProcessResult['reason'] | null }[]) {
  const box = createTempSandbox('git-read-'); cleanups.push(() => box.cleanup());
  const root = realpathSync(box.path); mkdirSync(join(root, '.git'));
  const requests: CommandProcessRequest[] = [];
  const identity = { launchId: randomUUID(), pid: 123, processGroupId: 123, startTime: 'test' };
  const processes: CommandProcessPort = { async start(request, confirm) {
    await confirm(identity); requests.push(request);
    const reply = replies.shift(); if (!reply) throw new Error('unexpected command');
    const result: CommandProcessResult = { exitCode: reply.exitCode ?? 0, signal: null, reason: reply.reason ?? null,
      outputBytes: 0, droppedOutputBytes: 0, stop: { confirmed: true } };
    return { identity, output: (async function* () { if (reply.output) yield { stream: 'stdout' as const, bytes: Buffer.from(reply.output) }; })(),
      result: Promise.resolve(result), stopped: Promise.resolve(result.stop),
      query: () => ({ identity, state: 'stopped', bufferedOutputBytes: 0 }), cancel: async () => ({ accepted: true }) };
  } };
  const baseline = { repositoryBindingId: 'binding', repositoryBindingRevision: 1, repoIdentity: 'repository',
    canonicalPath: root, gitCommonDir: join(root, '.git'), branch: 'main', baseCommit: 'a'.repeat(40) };
  return { session: createSimpleGitCommitDriver({ processes, confirmProcessIdentity: async value => ({ launchId: value.launchId }) }).open(baseline, () => {}), requests };
}

describe('simple-git read-only facts', () => {
  it('reads literal NUL-delimited paths and preserves empty results', async () => {
    const f = fixture([{ output: 'deleted file\0space * name\0' }, { output: 'tracked\0' }, { output: 'new\nfile\0' }, {}]);
    expect(await f.session.stagedPaths()).toEqual(['deleted file', 'space * name']);
    expect(await f.session.unstagedPaths()).toEqual(['tracked', 'new\nfile']);
    expect(await f.session.unmergedPaths!()).toEqual([]);
  });
  it('validates OIDs and distinguishes unrelated histories', async () => {
    const f = fixture([{ exitCode: 1 }, { exitCode: 1 }]);
    await expect(f.session.isAncestor!('bad', 'a'.repeat(40))).rejects.toMatchObject({ reason: 'invalid_git_output' });
    expect(await f.session.isAncestor!('a'.repeat(40), 'b'.repeat(40))).toBe(false);
    expect(await f.session.mergeBase!('a'.repeat(40), 'b'.repeat(40))).toBeNull();
  });
  it('rejects invalid UTF-8 and incomplete staged output', async () => {
    const a = fixture([{ output: Buffer.from([0xff, 0]) }]);
    await expect(a.session.stagedPaths()).rejects.toMatchObject({ reason: 'invalid_git_output' });
    const b = fixture([{ output: 'path' }]);
    await expect(b.session.stagedPaths()).rejects.toMatchObject({ reason: 'invalid_git_output' });
  });
  it('reads full commit facts and rejects mismatched index content', async () => {
    const head = 'a'.repeat(40), tree = 'b'.repeat(40), parent = 'c'.repeat(40);
    const f = fixture([{ output: head + '\n' }, { output: `tree ${tree}\nparent ${parent}\nauthor A <a@b> 1 +0000\ncommitter C <c@d> 1 +0000\n\nmessage\n` }]);
    expect(await f.session.facts(head)).toEqual({ head, tree, parents: [parent], message: 'message\n', author: { name: 'A', email: 'a@b' }, committer: { name: 'C', email: 'c@d' } });
    const bad = fixture([{ output: `100644 ${head} 0\tfile\0` }, { output: `${head} blob 3\nabc\n` }]);
    await expect(bad.session.verifyIndex!([{ path: 'file', state: 'present', indexObject: null, indexMode: null, protection: 'tracked', mode: 0o644, sizeBytes: 3, digest: '0'.repeat(64) }])).rejects.toMatchObject({ reason: 'index_source_mismatch' });
  });
  it('rejects unexpected output for boolean and absent facts and empty path records', async () => {
    const a = fixture([{ output: 'unexpected', exitCode: 1 }]);
    await expect(a.session.mergeBase!('a'.repeat(40), 'b'.repeat(40))).rejects.toMatchObject({ reason: 'invalid_git_output' });
    const b = fixture([{ output: 'unexpected', exitCode: 0 }]);
    await expect(b.session.isAncestor!('a'.repeat(40), 'b'.repeat(40))).rejects.toMatchObject({ reason: 'invalid_git_output' });
    const c = fixture([{ output: 'file\0\0' }]);
    await expect(c.session.stagedPaths()).rejects.toMatchObject({ reason: 'invalid_git_output' });
    const d = fixture([{ output: 'unexpected', exitCode: 1 }]);
    await expect(d.session.mergeHeads!()).rejects.toMatchObject({ reason: 'invalid_git_output' });
  });
  it('rejects malformed unmerged path output', async () => {
    const f = fixture([{ output: 'missing terminator' }]);
    await expect(f.session.unmergedPaths!()).rejects.toMatchObject({ reason: 'invalid_git_output' });
  });
  it('rejects failed branch lookup rather than inventing an absent branch', async () => {
    const f = fixture([{}, { exitCode: 128 }]);
    await expect(f.session.branchHead!('main')).rejects.toMatchObject({ reason: 'invalid_git_output' });
  });
  it('rejects a commit lookup whose returned identity differs from the requested identity', async () => {
    const f = fixture([{ output: 'b'.repeat(40) + '\n' }]);
    await expect(f.session.facts('a'.repeat(40))).rejects.toMatchObject({ reason: 'invalid_git_output' });
  });
});
