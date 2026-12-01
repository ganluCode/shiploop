import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { deriveObservedRepoIdentity } from '../../../packages/core/src/adapters/fs/repository-inspector.ts';
import { createGitPublicMetadataLock } from '../../../packages/core/src/adapters/fs/git-public-metadata-lock.ts';
import { createCommandProcessAdapter, observeCommandProcessStopped } from '../../../packages/core/src/adapters/process/command-process.ts';
import type { CommandProcessHandle, CommandProcessIdentity } from '../../../packages/core/src/ports/command-process.ts';
import type { openProcessRecoveryFixture } from '../process-recovery-matrix.ts';
import { until } from '../process-matrix.ts';
import { git } from '../git-repo.ts';
export async function runGitRecovery(f: Awaited<ReturnType<typeof openProcessRecoveryFixture>>, writer: CommandProcessHandle) {
  const lock = createGitPublicMetadataLock(), binding = f.workspace.binding;
  if (!binding.gitCommonDir) throw new Error('git_common_dir_missing');
  const input = {operationId: randomUUID(), repoIdentity: binding.repoIdentity, gitCommonDir: binding.gitCommonDir, workspacePath: f.workspace.canonicalPath};
  const root = join(f.workspace.canonicalPath, '.harness-recovery'), claim = join(binding.gitCommonDir, 'shiploop-baseline.claim');
  const beforeRefs = git(['show-ref'], f.workspace.canonicalPath);
  const first = await lock.acquire(input);
  const trace: unknown[] = [{owner: input.operationId, phase: 'entered'}];
  let identity: CommandProcessIdentity | undefined;
  let contender: CommandProcessHandle | undefined;
  let failure: unknown;
  const process = createCommandProcessAdapter({stopGraceMs: 100, stopConfirmMs: 2000});
  let drain: Promise<void> | undefined;
  try {
    const second = {...input, operationId: randomUUID()};
    contender = await process.start({argv: [globalThis.process.execPath, '--import', fileURLToPath(new URL('../node-ts-loader/register.mjs', import.meta.url)),
      fileURLToPath(new URL('./git-contender.ts', import.meta.url)), JSON.stringify(second), root], cwd: input.workspacePath, environment: {},
      timeoutMs: 15000, maxInputBytes: 65536, maxOutputBytes: 65536}, async id => {identity = id; return {launchId: id.launchId};});
    drain = (async () => {for await (const _chunk of contender!.output) {}})(); void drain.catch(() => {});
    await until(() => existsSync(join(root, 'contender.waiting')), 'real contender got resource_busy');
    expect(existsSync(join(root, 'contender.effect'))).toBe(false);
    first.assertCurrent?.(); writeFileSync(join(root, 'holder.effect'), input.operationId);
    trace.push({waiting: JSON.parse(readFileSync(join(root, 'contender.waiting'), 'utf8')), claim: readFileSync(claim, 'utf8')});
    await first.release(); writeFileSync(join(root, 'holder.released'), 'released');
    expect(await contender.result).toMatchObject({exitCode: 0, stop: {confirmed: true}});
    expect(readFileSync(join(root, 'contender.effect'), 'utf8')).toBe(second.operationId);
    trace.push({phase: 'contender-effect-after-release', second, result: await contender.result});
    expect(existsSync(claim)).toBe(false); // no claim is held during any model wait
    const recovered = {...input, operationId: randomUUID()};
    await lock.acquire(recovered); // simulate lost handle; ownership is still durable
    expect(await lock.releaseRecovered({...recovered, operationId: randomUUID()})).toBe(false);
    expect(existsSync(claim)).toBe(true);
    await writer.cancel(); await writer.result;
    expect(await observeCommandProcessStopped(writer.identity)).toEqual({confirmed: true});
    expect(await lock.inspectRecovered!(recovered)).toBe(true);
    expect(await lock.releaseRecovered(recovered)).toBe(true);
    expect(await lock.releaseRecovered(recovered)).toBe(true);
    trace.push({exactStoppedOwner: recovered, stop: await observeCommandProcessStopped(writer.identity)});
    // An external edit AFTER publication must invalidate the previously prepared release.
    const external = join(input.workspacePath, 'external-progress.txt');
    const drift = await f.recover(undefined, async () => { writeFileSync(external, 'external-change-preserve'); });
    expect(drift.evidence.status).toBe('quarantined');
    expect(drift.evidence.gaps).toContain('workspace_changed_during_recovery');
    expect(f.createResources().readForRecovery(f.identity).leases.length).toBeGreaterThan(0);
    trace.push({externalDrift: drift});
    // Retain a precise claim behind a native lock; do not unlink either one.
    const nativeOwner = {...input, operationId: randomUUID()};
    await lock.acquire(nativeOwner);
    const native = join(binding.gitCommonDir, 'index.lock'); writeFileSync(native, 'native-sentinel');
    expect(await lock.releaseRecovered(nativeOwner)).toBe(false);
    await expect(lock.acquire(input)).rejects.toMatchObject({code: 'resource_busy'});
    expect(readFileSync(native, 'utf8')).toBe('native-sentinel');
    trace.push({nativeOwner, native: readFileSync(native, 'utf8'), claim: readFileSync(claim, 'utf8')});
    // Separate owned temporary repo: unknown owner refusal is not masked by the native lock above.
    const unknownCommon = join(f.box.repoDirB, '.git');
    const unknownOwner = {...input, gitCommonDir: unknownCommon, workspacePath: f.box.repoDirB,
      repoIdentity: deriveObservedRepoIdentity(unknownCommon), operationId: randomUUID()};
    const unknownClaim = join(unknownCommon, 'shiploop-baseline.claim'); writeFileSync(unknownClaim, '{unknown-owner');
    await expect(lock.acquire(unknownOwner)).rejects.toMatchObject({code: 'resource_busy'});
    expect(await lock.releaseRecovered(unknownOwner)).toBe(false);
    expect(readFileSync(unknownClaim, 'utf8')).toBe('{unknown-owner');
    expect(readFileSync(external, 'utf8')).toBe('external-change-preserve');
    expect(git(['show-ref'], input.workspacePath)).toBe(beforeRefs);
    trace.push({unknownOwner, unknownClaim: readFileSync(unknownClaim, 'utf8')});
  } catch (error) {failure = error;}
  finally {
    try { await first.release(); } catch (error) {failure ??= error;}
    if (identity) {try {const stopped = await createCommandProcessAdapter({stopConfirmMs: 2000}).recoverStop!(identity);
      trace.push({identity, stopped}); if (!stopped.confirmed) throw new Error('git_contender_stop_unknown');
    } catch (error) {failure ??= error;} }
    try {await drain;} catch (error) {failure ??= error;}
    writeFileSync(join(root, 'git-trace.json'), JSON.stringify(trace, null, 2));
  }
  if (failure !== undefined) throw failure;
  return trace;
}
