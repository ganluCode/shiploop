import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CommandProcessPort, ConfirmCommandProcessIdentity } from '../../ports/command-process.js';
import type {
  IntegrationMergeOutcome, IntegrationWorkspaceAdapter, IntegrationWorkspaceFacts,
  IntegrationWorkspaceHandle, IntegrationWorkspaceOutcome, IntegrationWorkspacePrepareInput,
  IntegrationWorkspaceReason, IntegrationWorkspaceStep,
} from '../../ports/integration-workspace.js';
import type { GitPublicMetadataLock } from '../../ports/git-public-metadata-lock.js';
import { createGitPublicMetadataLock } from './git-public-metadata-lock.js';
import { deriveObservedRepoIdentity } from './repository-inspector.js';
import { matchesRepositoryIdentity } from './repository-identity.js';
import { deriveRepoIdentity } from '../../ports/repository-inspector.js';
import { createCommandProcessAdapter } from '../process/command-process.js';

const SYSTEM_ENV = Object.freeze({
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull,
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_PAGER: 'cat', PAGER: 'cat',
});
const GIT_PREFIX = ['/usr/bin/git', '--no-pager', '--no-optional-locks',
  '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'protocol.allow=never'];
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OWNER_FILE = 'shiploop-integration-owner.json';
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

type GitResult = {
  readonly output: Buffer;
  readonly exitCode: number | null;
  readonly reason: string | null;
  readonly signal: string | null;
};
type SourceSnapshot = {
  readonly head: string;
  readonly commonDir: string;
  readonly refs: string;
  readonly remoteRefs: string;
  readonly indexDigest: string;
  readonly status: string;
};
type State = {
  readonly input: IntegrationWorkspacePrepareInput;
  readonly source: SourceSnapshot;
  readonly privateGitDir: string;
  readonly workspaceId: string;
};

class IntegrationGitError extends Error {
  readonly reason: IntegrationWorkspaceReason;
  readonly stopConfirmed: boolean;
  constructor(reason: IntegrationWorkspaceReason, stopConfirmed = true) {
    super(`IntegrationGit: ${reason}`);
    this.name = 'IntegrationGitError';
    this.reason = reason;
    this.stopConfirmed = stopConfirmed;
  }
}

function text(bytes: Buffer): string {
  const value = bytes.toString('utf8');
  if (!Buffer.from(value, 'utf8').equals(bytes)) throw new IntegrationGitError('git_failed');
  return value;
}
function oid(value: string): string {
  const result = value.trim();
  if (!OID.test(result)) throw new IntegrationGitError('git_failed');
  return result;
}
function sha(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
function inside(root: string, value: string): boolean {
  const suffix = relative(root, value);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`));
}
function details(error: unknown): Readonly<Record<string, unknown>> {
  if (error instanceof IntegrationGitError) return { reason: error.reason, stopConfirmed: error.stopConfirmed };
  return { reason: 'git_failed' };
}

export function createIntegrationGitWorkspace(options: {
  /** DAG integration consumes frozen objects; final delivery protects the live checkout. */
  readonly targetMode?: 'checkout' | 'frozen_commit';
  readonly commandProcess?: CommandProcessPort;
  readonly confirmProcessIdentity: ConfirmCommandProcessIdentity;
  readonly metadataLock?: GitPublicMetadataLock;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}): IntegrationWorkspaceAdapter {
  if (!options || typeof options.confirmProcessIdentity !== 'function') {
    throw new TypeError('createIntegrationGitWorkspace: confirmProcessIdentity is required');
  }
  const processes = options.commandProcess ?? createCommandProcessAdapter();
  const metadataLock = options.metadataLock ?? createGitPublicMetadataLock();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000
    || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > MAX_OUTPUT_BYTES) {
    throw new TypeError('createIntegrationGitWorkspace: invalid process limits');
  }
  const states = new Map<string, State>();

  async function withLock<T>(input: IntegrationWorkspacePrepareInput, workspacePath: string,
    work: (beforeLaunch: () => void) => Promise<T>): Promise<T> {
    let lease;
    try {
      lease = await metadataLock.acquire({ repoIdentity: input.plan.target.repoIdentity, workspacePath,
        gitCommonDir: input.plan.target.gitCommonDir, operationId: randomUUID(), signal: input.signal });
    } catch {
      throw new IntegrationGitError('git_lock_present');
    }
    let stopConfirmed = true;
    const beforeLaunch = () => {
      if (input.signal?.aborted) throw new IntegrationGitError('cancelled');
      lease.assertCurrent?.();
      input.beforeWrite?.();
    };
    try {
      beforeLaunch();
      return await work(beforeLaunch);
    } catch (error) {
      // An absent exit/stop receipt is not permission for another metadata writer.
      if (error instanceof IntegrationGitError && !error.stopConfirmed) stopConfirmed = false;
      throw error;
    } finally { if (stopConfirmed) await lease.release(); }
  }

  async function run(cwd: string, args: readonly string[], input: IntegrationWorkspacePrepareInput,
    allowedExitCodes: readonly number[] = [0], stdin?: Uint8Array, beforeLaunch?: () => void): Promise<GitResult> {
    if (await safeRealpath(cwd) !== cwd) throw new IntegrationGitError('path_changed');
    const commonDir = input.plan.target.gitCommonDir;
    if (await safeRealpath(commonDir) !== commonDir
      || (!matchesRepositoryIdentity(deriveObservedRepoIdentity(commonDir), input.plan.target.repoIdentity)
        && deriveRepoIdentity(commonDir) !== input.plan.target.repoIdentity)) throw new IntegrationGitError('repo_identity_changed');
    let handle;
    try {
      handle = await processes.start({
      argv: [...GIT_PREFIX, ...args], cwd,
      environment: { ...SYSTEM_ENV, ...(input.gitIdentity ? {
        GIT_AUTHOR_NAME: input.gitIdentity.name,
        GIT_AUTHOR_EMAIL: input.gitIdentity.email,
        GIT_COMMITTER_NAME: input.gitIdentity.name,
        GIT_COMMITTER_EMAIL: input.gitIdentity.email,
      } : {}) },
      stdin, timeoutMs, maxInputBytes: 65_536, maxOutputBytes,
      }, async identity => {
        const receipt = await options.confirmProcessIdentity(identity);
        // The durable identity commit yields; fence again before the supervisor releases Git.
        beforeLaunch?.();
        if (input.signal?.aborted) throw new IntegrationGitError('cancelled');
        return receipt;
      }, input.signal);
    } catch (error) {
      if (error instanceof Error && error.message.includes('stop_unconfirmed')) throw new IntegrationGitError('stop_unconfirmed', false);
      throw new IntegrationGitError('git_failed');
    }
    const stdout: Buffer[] = [];
    let outputBytes = 0;
    try {
      for await (const event of handle.output) {
        outputBytes += event.bytes.byteLength;
        if (outputBytes > maxOutputBytes) await handle.cancel();
        else if (event.stream === 'stdout') stdout.push(Buffer.from(event.bytes));
      }
    } catch {
      let stopped = false;
      try { await handle.cancel(); stopped = (await handle.stopped).confirmed; } catch { /* Retain the lock without a stop receipt. */ }
      throw new IntegrationGitError(stopped ? 'git_failed' : 'stop_unconfirmed', stopped);
    }
    let result, stopped: boolean;
    try {
      result = await handle.result;
      stopped = result.stop.confirmed && (await handle.stopped).confirmed;
    } catch { throw new IntegrationGitError('stop_unconfirmed', false); }
    if (!stopped) throw new IntegrationGitError('stop_unconfirmed', false);
    if (result.droppedOutputBytes > 0 || outputBytes > maxOutputBytes) throw new IntegrationGitError('git_failed');
    if (result.reason !== null || result.signal !== null) throw new IntegrationGitError('operation_unknown');
    if (!allowedExitCodes.includes(result.exitCode ?? -1)) {
      return { output: Buffer.concat(stdout), exitCode: result.exitCode, reason: result.reason, signal: result.signal };
    }
    return { output: Buffer.concat(stdout), exitCode: result.exitCode, reason: result.reason, signal: result.signal };
  }

  async function safeRealpath(path: string): Promise<string> {
    try { return await realpath(path); } catch { throw new IntegrationGitError('path_changed'); }
  }
  async function sourceSnapshot(input: IntegrationWorkspacePrepareInput): Promise<SourceSnapshot> {
    const source = input.plan.target.canonicalPath;
    const commonDir = await safeRealpath(text((await run(source,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'], input)).output).trim());
    if (options.targetMode === 'frozen_commit') {
      return { commonDir, head: input.plan.target.baseCommit, refs: '', remoteRefs: '', indexDigest: '', status: '' };
    }
    const head = oid(text((await run(source, ['rev-parse', '--verify', 'HEAD^{commit}'], input)).output));
    const targetRef = await run(source, ['symbolic-ref', '--quiet', 'HEAD'], input, [0, 1]);
    if (targetRef.exitCode !== 0 && targetRef.exitCode !== 1) throw new IntegrationGitError('git_failed');
    const refs = targetRef.exitCode === 0 ? text(targetRef.output).trim() : 'HEAD';
    const remoteRefs = '';
    const indexPath = text((await run(source, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], input)).output).trim();
    let indexDigest: string;
    try { indexDigest = sha(await readFile(indexPath)); } catch { throw new IntegrationGitError('source_changed'); }
    const status = text((await run(source, ['status', '--porcelain=v1', '-z'], input)).output);
    return { head, commonDir, refs, remoteRefs, indexDigest, status };
  }
  async function verifyTarget(input: IntegrationWorkspacePrepareInput): Promise<SourceSnapshot> {
    const plan = input.plan;
    const sourcePath = await safeRealpath(plan.target.canonicalPath);
    if (sourcePath !== plan.target.canonicalPath) throw new IntegrationGitError('path_changed');
    const snapshot = await sourceSnapshot(input);
    if (snapshot.commonDir !== plan.target.gitCommonDir
      || (!matchesRepositoryIdentity(deriveObservedRepoIdentity(snapshot.commonDir), plan.target.repoIdentity)
        && deriveRepoIdentity(snapshot.commonDir) !== plan.target.repoIdentity)) {
      throw new IntegrationGitError('repo_identity_changed');
    }
    // Source HEAD may advance before integration; merge only the frozen object.
    if (snapshot.status !== '') throw new IntegrationGitError('source_dirty');
    const base = await run(sourcePath, ['cat-file', '-e', `${plan.target.baseCommit}^{commit}`], input, [0, 1]);
    if (base.exitCode !== 0) throw new IntegrationGitError('input_missing');
    return snapshot;
  }
  async function privateGitDir(path: string, input: IntegrationWorkspacePrepareInput): Promise<string> {
    const value = text((await run(path, ['rev-parse', '--path-format=absolute', '--git-dir'], input)).output).trim();
    return await safeRealpath(value);
  }
  async function lockPresent(privateDir: string, commonDir: string, input: IntegrationWorkspacePrepareInput): Promise<boolean> {
    const paths = [join(privateDir, 'index.lock'), join(privateDir, 'HEAD.lock'), join(commonDir, 'packed-refs.lock'), join(commonDir, 'index.lock')];
    for (const path of paths) {
      try { await access(path, constants.F_OK); return true; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new IntegrationGitError('git_lock_present');
      }
    }
    // Asking Git for the path also verifies that a replaced .git marker is noticed before mutation.
    const actualPrivate = await privateGitDir(input.plan.target.canonicalPath, input);
    if (actualPrivate !== commonDir && !inside(join(commonDir, 'worktrees'), actualPrivate)) {
      throw new IntegrationGitError('repo_identity_changed');
    }
    return false;
  }
  async function facts(path: string, input: IntegrationWorkspacePrepareInput): Promise<IntegrationWorkspaceFacts> {
    const branch = await run(path, ['symbolic-ref', '--quiet', 'HEAD'], input, [0, 1]);
    if (branch.exitCode === 0) throw new IntegrationGitError('workspace_branch_changed');
    if (branch.exitCode !== 1) throw new IntegrationGitError('git_failed');
    const head = oid(text((await run(path, ['rev-parse', '--verify', 'HEAD^{commit}'], input)).output));
    const tree = oid(text((await run(path, ['rev-parse', '--verify', 'HEAD^{tree}'], input)).output));
    const raw = text((await run(path, ['cat-file', 'commit', head], input)).output);
    const split = raw.indexOf('\n\n');
    if (split < 0) throw new IntegrationGitError('git_failed');
    const parents = raw.slice(0, split).split('\n').filter(line => line.startsWith('parent ')).map(line => oid(line.slice(7)));
    const statusPorcelain = text((await run(path, ['status', '--porcelain=v1', '-z'], input)).output);
    const unresolvedRaw = text((await run(path, ['ls-files', '-u', '-z'], input)).output);
    const unresolvedPaths = unresolvedRaw ? [...new Set(unresolvedRaw.slice(0, -1).split('\0').map(record => record.slice(record.indexOf('\t') + 1)))] : [];
    return { head, tree, parents, statusPorcelain, unresolvedPaths };
  }
  function makeHandle(state: State, status: IntegrationWorkspaceHandle['status'], currentHead: string,
    steps: readonly IntegrationWorkspaceStep[], workspaceFacts: IntegrationWorkspaceFacts): IntegrationWorkspaceHandle {
    return Object.freeze({ workspaceId: state.workspaceId, ownerId: state.input.owner.ownerId,
      ownerVersion: state.input.owner.ownerVersion, path: state.input.integrationPath,
      gitCommonDir: state.input.plan.target.gitCommonDir, repoIdentity: state.input.plan.target.repoIdentity,
      targetBase: state.input.plan.target.baseCommit, plan: structuredClone(state.input.plan), gitIdentity: { ...state.input.gitIdentity },
      status, currentHead, steps: [...steps], facts: workspaceFacts });
  }
  function outcome(status: IntegrationWorkspaceOutcome['status'], reason: IntegrationWorkspaceReason | null,
    workspace: IntegrationWorkspaceHandle | null, extra: Readonly<Record<string, unknown>> = {}): IntegrationWorkspaceOutcome {
    return { status, reason, workspace, details: { ...(reason ? { reason } : {}), ...extra } };
  }
  async function markerMatches(state: State, input: IntegrationWorkspaceHandle): Promise<boolean> {
    if (input.workspaceId !== state.workspaceId || input.ownerId !== state.input.owner.ownerId
      || input.ownerVersion !== state.input.owner.ownerVersion || input.path !== state.input.integrationPath) return false;
    try {
      const raw = JSON.parse((await readFile(join(state.privateGitDir, OWNER_FILE), 'utf8')));
      return raw && raw.workspaceId === state.workspaceId && raw.ownerId === state.input.owner.ownerId
        && raw.ownerVersion === state.input.owner.ownerVersion && raw.planId === state.input.plan.integrationId;
    } catch { return false; }
  }
  async function sourceUnchanged(state: State, input: IntegrationWorkspacePrepareInput): Promise<boolean> {
    const after = await sourceSnapshot(input);
    return after.head === state.source.head && after.commonDir === state.source.commonDir
      && after.refs === state.source.refs && after.remoteRefs === state.source.remoteRefs
      && after.indexDigest === state.source.indexDigest && after.status === state.source.status;
  }

  async function prepare(input: IntegrationWorkspacePrepareInput): Promise<IntegrationWorkspaceOutcome> {
    let state: State | undefined;
    try {
      // Retain the admitted SHA/order even if the caller later reuses its input object.
      input = { ...input, plan: structuredClone(input.plan), owner: { ...input.owner }, gitIdentity: { ...input.gitIdentity } };
      if (!input.plan || !input.plan.target || !input.integrationPath || !isAbsolute(input.integrationPath)
        || input.integrationPath.includes('\0') || input.integrationPath === input.plan.target.canonicalPath
        || inside(input.plan.target.canonicalPath, input.integrationPath)
        || !input.owner.ownerId || !Number.isSafeInteger(input.owner.ownerVersion) || input.owner.ownerVersion < 1
        || input.gitIdentity.confirmed !== true) {
        throw new IntegrationGitError('workspace_creation_failed');
      }
      const path = resolve(input.integrationPath);
      try { await lstat(path); throw new IntegrationGitError('workspace_creation_failed'); }
      catch (error) { if (error instanceof IntegrationGitError) throw error; if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const parent = await safeRealpath(dirname(path));
      if (parent !== dirname(path)) throw new IntegrationGitError('path_changed');
      const source = await verifyTarget(input);
      const workspaceId = input.plan.integrationId;
      state = { input: { ...input, integrationPath: path }, source, privateGitDir: '', workspaceId };
      const added = await withLock(input, input.plan.target.canonicalPath, beforeLaunch =>
        run(input.plan.target.canonicalPath,
          ['worktree', 'add', '--detach', path, input.plan.target.baseCommit], input, [0], undefined, beforeLaunch));
      if (added.exitCode !== 0 || added.reason !== null) throw new IntegrationGitError('workspace_creation_failed');
      if (await safeRealpath(path) !== path) throw new IntegrationGitError('path_changed');
      const privateDir = await privateGitDir(path, input);
      state = { ...state, privateGitDir: privateDir };
      if (await lockPresent(privateDir, source.commonDir, input)) throw new IntegrationGitError('git_lock_present');
      const workspaceFacts = await facts(path, input);
      if (workspaceFacts.head !== input.plan.target.baseCommit || workspaceFacts.statusPorcelain !== '') {
        throw new IntegrationGitError('workspace_creation_failed');
      }
      input.beforeWrite?.();
      if (input.signal?.aborted) throw new IntegrationGitError('cancelled');
      await writeFile(join(privateDir, OWNER_FILE), JSON.stringify({ workspaceId, ownerId: input.owner.ownerId,
        ownerVersion: input.owner.ownerVersion, planId: input.plan.integrationId, targetBase: input.plan.target.baseCommit }) + '\n', { flag: 'wx', mode: 0o600 });
      if (!(await sourceUnchanged(state, input))) throw new IntegrationGitError('source_changed');
      states.set(workspaceId, state);
      const workspace = makeHandle(state, 'ready', workspaceFacts.head, [], workspaceFacts);
      return outcome('ready', null, workspace, { workspaceId, ownerId: input.owner.ownerId, path });
    } catch (error) {
      const reason = error instanceof IntegrationGitError ? error.reason : 'workspace_creation_failed';
      const status = reason === 'stop_unconfirmed' || reason === 'operation_unknown' ? 'unknown' : 'blocked';
      return outcome(status, reason, null, { path: input.integrationPath, ...details(error) });
    }
  }

  async function merge(workspace: IntegrationWorkspaceHandle): Promise<IntegrationMergeOutcome> {
    const state = states.get(workspace.workspaceId);
    const noSteps = workspace.steps ?? [];
    if (!state || !(await markerMatches(state, workspace))) {
      return { ...outcome('blocked', 'workspace_not_owned', null), steps: noSteps };
    }
    let current = workspace;
    try {
      if (current.status === 'cleaned') return { ...outcome('blocked', 'workspace_already_cleaned', current), steps: current.steps };
      for (;;) {
      if (await safeRealpath(state.input.integrationPath) !== state.input.integrationPath) throw new IntegrationGitError('path_changed');
      const actualFacts = await facts(state.input.integrationPath, state.input);
      if (actualFacts.head !== current.currentHead) throw new IntegrationGitError('workspace_head_drift');
      if (actualFacts.statusPorcelain !== '') throw new IntegrationGitError('workspace_not_clean');
      if (await lockPresent(state.privateGitDir, state.source.commonDir, state.input)) throw new IntegrationGitError('git_lock_present');
      if (!(await sourceUnchanged(state, state.input))) throw new IntegrationGitError('source_changed');
      const next = state.input.plan.mergeOrder[current.steps.length];
      if (next === undefined) return { ...outcome('succeeded', null, current.status === 'succeeded' ? current : makeHandle(state, 'succeeded', current.currentHead, current.steps, actualFacts), { complete: true }), steps: current.steps };
      const predecessor = state.input.plan.predecessors.find(item => item.featureId === next);
      const inputSha = predecessor?.delivery?.commitSha;
      if (!inputSha) throw new IntegrationGitError('input_not_approved');
      const object = await run(state.input.integrationPath, ['cat-file', '-e', `${inputSha}^{commit}`], state.input, [0, 1]);
      if (object.exitCode !== 0) throw new IntegrationGitError('input_missing');
      const included = await run(state.input.integrationPath, ['merge-base', '--is-ancestor', inputSha, actualFacts.head], state.input, [0, 1]);
      if (included.exitCode === 0) {
        const step: IntegrationWorkspaceStep = { ordinal: current.steps.length + 1, featureId: next, inputSha,
          parentBefore: actualFacts.head, parents: actualFacts.parents, commitSha: actualFacts.head,
          treeSha: actualFacts.tree, status: 'already_included' };
        const steps = [...current.steps, step];
        state.input.beforeWrite?.();
        if (state.input.signal?.aborted) throw new IntegrationGitError('cancelled');
        await writeFile(join(state.privateGitDir, OWNER_FILE), JSON.stringify({ workspaceId: state.workspaceId,
          ownerId: state.input.owner.ownerId, ownerVersion: state.input.owner.ownerVersion,
          planId: state.input.plan.integrationId, targetBase: state.input.plan.target.baseCommit, steps }) + '\n', { mode: 0o600 });
        if (!(await sourceUnchanged(state, state.input))) throw new IntegrationGitError('source_changed');
        current = makeHandle(state, 'ready', actualFacts.head, steps, actualFacts);
        state.input.onStep?.(current);
        if (steps.length === state.input.plan.mergeOrder.length) {
          const completed = makeHandle(state, 'succeeded', actualFacts.head, steps, actualFacts);
          return { ...outcome('succeeded', null, completed, { complete: true }), steps };
        }
        continue;
      }
      const parentBefore = actualFacts.head;
      const merged = await withLock(state.input, state.input.integrationPath, beforeLaunch =>
        run(state.input.integrationPath, ['merge', '--no-ff', '--no-commit', '--no-edit', inputSha], state.input, [0, 1], undefined, beforeLaunch));
      const afterMerge = await facts(state.input.integrationPath, state.input);
      if (merged.exitCode !== 0 || afterMerge.unresolvedPaths.length > 0) {
        const reason: IntegrationWorkspaceReason = afterMerge.unresolvedPaths.length > 0 ? 'merge_conflict' : 'merge_failed';
        current = makeHandle(state, 'blocked', afterMerge.head, current.steps, afterMerge);
        return { ...outcome('blocked', reason, current, { inputSha, parentBefore, unresolvedPaths: afterMerge.unresolvedPaths }), steps: current.steps };
      }
      const mergeHead = text((await run(state.input.integrationPath, ['rev-parse', '--verify', 'MERGE_HEAD'], state.input)).output).trim();
      if (mergeHead !== inputSha) throw new IntegrationGitError('commit_facts_mismatch');
      const message = `Merge ${inputSha} into ShipLoop integration ${state.input.plan.integrationId}\n`;
      const committed = await withLock(state.input, state.input.integrationPath, beforeLaunch =>
        run(state.input.integrationPath, ['commit', '--no-gpg-sign', '--cleanup=verbatim', '--file=-'], state.input, [0], Buffer.from(message), beforeLaunch));
      if (committed.exitCode !== 0) throw new IntegrationGitError('merge_failed');
      const afterCommit = await facts(state.input.integrationPath, state.input);
      if (afterCommit.head === parentBefore || afterCommit.parents[0] !== parentBefore || !afterCommit.parents.includes(inputSha)
        || afterCommit.statusPorcelain !== '') throw new IntegrationGitError('commit_facts_mismatch');
      const step: IntegrationWorkspaceStep = { ordinal: current.steps.length + 1, featureId: next, inputSha,
        parentBefore, parents: afterCommit.parents, commitSha: afterCommit.head, treeSha: afterCommit.tree, status: 'succeeded' };
      const steps = [...current.steps, step];
      state.input.beforeWrite?.();
      if (state.input.signal?.aborted) throw new IntegrationGitError('cancelled');
      await writeFile(join(state.privateGitDir, OWNER_FILE), JSON.stringify({ workspaceId: state.workspaceId,
        ownerId: state.input.owner.ownerId, ownerVersion: state.input.owner.ownerVersion,
        planId: state.input.plan.integrationId, targetBase: state.input.plan.target.baseCommit, steps }) + '\n', { mode: 0o600 });
      if (!(await sourceUnchanged(state, state.input))) throw new IntegrationGitError('source_changed');
      current = makeHandle(state, 'ready', afterCommit.head, steps, afterCommit);
      state.input.onStep?.(current);
      if (steps.length === state.input.plan.mergeOrder.length) {
        const completed = makeHandle(state, 'succeeded', afterCommit.head, steps, afterCommit);
        return { ...outcome('succeeded', null, completed, { complete: true }), steps };
      }
    }
    } catch (error) {
      const reason = error instanceof IntegrationGitError ? error.reason : 'git_failed';
      const status = reason === 'stop_unconfirmed' || reason === 'operation_unknown' ? 'unknown' : 'blocked';
      return { ...outcome(status, reason, current, details(error)), steps: current.steps };
    }
  }

  async function cleanup(workspace: IntegrationWorkspaceHandle): Promise<IntegrationWorkspaceOutcome> {
    const state = states.get(workspace.workspaceId);
    if (!state || !(await markerMatches(state, workspace))) return outcome('blocked', 'workspace_not_owned', null);
    try {
      if ((workspace.status !== 'ready' && workspace.status !== 'succeeded') || workspace.steps.length !== state.input.plan.mergeOrder.length) {
        return outcome('blocked', 'workspace_not_clean', workspace);
      }
      await verifyTarget(state.input);
      const current = await facts(state.input.integrationPath, state.input);
      if (current.head !== workspace.currentHead) return outcome('blocked', 'workspace_head_drift', workspace);
      if (current.statusPorcelain !== '' || current.unresolvedPaths.length > 0) return outcome('blocked', 'workspace_not_clean', workspace);
      if (await lockPresent(state.privateGitDir, state.source.commonDir, state.input)) return outcome('blocked', 'git_lock_present', workspace);
      if (!(await sourceUnchanged(state, state.input))) return outcome('blocked', 'source_changed', workspace);
      const removed = await withLock(state.input, state.input.plan.target.canonicalPath, beforeLaunch => run(state.input.plan.target.canonicalPath,
        ['worktree', 'remove', state.input.integrationPath], state.input, [0], undefined, beforeLaunch));
      if (removed.exitCode !== 0 || removed.reason !== null) return outcome('blocked', 'workspace_not_clean', workspace);
      try { await lstat(state.input.integrationPath); return outcome('blocked', 'workspace_not_clean', workspace); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (!(await sourceUnchanged(state, state.input))) return outcome('blocked', 'source_changed', workspace);
      states.delete(workspace.workspaceId);
      const cleaned = Object.freeze({ ...workspace, status: 'cleaned' as const });
      return outcome('cleaned', null, cleaned, { workspaceId: workspace.workspaceId });
    } catch (error) {
      const reason = error instanceof IntegrationGitError ? error.reason : 'git_failed';
      return outcome(reason === 'stop_unconfirmed' || reason === 'operation_unknown' ? 'unknown' : 'blocked', reason, workspace, details(error));
    }
  }
  async function resume(input: IntegrationWorkspacePrepareInput, workspace: IntegrationWorkspaceHandle): Promise<IntegrationWorkspaceOutcome> {
    try {
      input = { ...input, plan: structuredClone(input.plan), owner: { ...input.owner }, gitIdentity: { ...input.gitIdentity } };
      if (input.integrationPath !== workspace.path || !isDeepStrictEqual(input.plan, workspace.plan)
        || workspace.ownerId !== input.owner.ownerId || workspace.ownerVersion !== input.owner.ownerVersion) throw new IntegrationGitError('workspace_not_owned');
      const source = await verifyTarget(input);
      const privateDir = await privateGitDir(input.integrationPath, input);
      const state: State = { input, source, privateGitDir: privateDir, workspaceId: workspace.workspaceId };
      if (!await markerMatches(state, workspace)) throw new IntegrationGitError('workspace_not_owned');
      const observed = await facts(input.integrationPath, input);
      if (!isDeepStrictEqual(observed, workspace.facts) || observed.statusPorcelain !== '') throw new IntegrationGitError('workspace_head_drift');
      input.beforeWrite?.();
      states.set(workspace.workspaceId, state);
      return outcome('ready', null, workspace);
    } catch (error) {
      const reason = error instanceof IntegrationGitError ? error.reason : 'git_failed';
      return outcome(reason === 'stop_unconfirmed' ? 'unknown' : 'blocked', reason, workspace);
    }
  }
  async function recoverMerge(input: IntegrationWorkspacePrepareInput, workspace: IntegrationWorkspaceHandle): Promise<IntegrationMergeOutcome> {
    try {
      if (options.targetMode !== 'frozen_commit' || input.integrationPath !== workspace.path
        || !isDeepStrictEqual(input.plan, workspace.plan) || workspace.ownerId !== input.owner.ownerId
        || workspace.ownerVersion !== input.owner.ownerVersion) throw new IntegrationGitError('workspace_not_owned');
      const source = await verifyTarget(input);
      const privateDir = await privateGitDir(input.integrationPath, input);
      const state: State = { input, source, privateGitDir: privateDir, workspaceId: workspace.workspaceId };
      if (!await markerMatches(state, workspace)) throw new IntegrationGitError('workspace_not_owned');
      const next = input.plan.mergeOrder[workspace.steps.length];
      const inputSha = input.plan.predecessors.find(parent => parent.featureId === next)?.delivery?.commitSha;
      const expectedHead = workspace.steps.at(-1)?.commitSha ?? input.plan.target.baseCommit;
      if (!next || !inputSha || workspace.currentHead !== expectedHead) throw new IntegrationGitError('input_not_approved');
      const result = await withLock(input, input.integrationPath, async beforeLaunch => {
        const current = await facts(input.integrationPath, input);
        if (current.head !== expectedHead || current.unresolvedPaths.length) throw new IntegrationGitError('workspace_head_drift');
        if (await lockPresent(privateDir, source.commonDir, input)) throw new IntegrationGitError('git_lock_present');
        const mergeHead = oid(text((await run(input.integrationPath, ['rev-parse', '--verify', 'MERGE_HEAD'], input)).output));
        if (mergeHead !== inputSha) throw new IntegrationGitError('input_not_approved');
        const merged = await run(input.integrationPath, ['merge-tree', '--write-tree', expectedHead, inputSha], input, [0, 1], undefined, beforeLaunch);
        if (merged.exitCode !== 0) throw new IntegrationGitError('merge_conflict');
        const expectedTree = oid(text(merged.output));
        const verifyTree = async () => {
          const index = await run(input.integrationPath, ['write-tree'], input, [0], undefined, beforeLaunch);
          const unstaged = await run(input.integrationPath, ['diff', '--quiet'], input, [0, 1]);
          const untracked = await run(input.integrationPath, ['ls-files', '--others', '--exclude-standard', '-z'], input);
          const head = oid(text((await run(input.integrationPath, ['rev-parse', '--verify', 'HEAD'], input)).output));
          const parent = oid(text((await run(input.integrationPath, ['rev-parse', '--verify', 'MERGE_HEAD'], input)).output));
          if (index.exitCode !== 0 || oid(text(index.output)) !== expectedTree || unstaged.exitCode !== 0
            || untracked.output.length || head !== expectedHead || parent !== inputSha) throw new IntegrationGitError('workspace_dirty');
        };
        await verifyTree();
        beforeLaunch();
        await verifyTree();
        const committed = await run(input.integrationPath, ['commit', '--no-gpg-sign', '--cleanup=verbatim', '--file=-'],
          input, [0], Buffer.from(`Merge ${inputSha} into ShipLoop integration ${input.plan.integrationId}\n`), beforeLaunch);
        if (committed.exitCode !== 0) throw new IntegrationGitError('merge_failed');
        const after = await facts(input.integrationPath, input);
        if (after.tree !== expectedTree || !isDeepStrictEqual(after.parents, [expectedHead, inputSha])
          || after.statusPorcelain !== '') throw new IntegrationGitError('commit_facts_mismatch');
        const steps = [...workspace.steps, { ordinal: workspace.steps.length + 1, featureId: next, inputSha,
          parentBefore: expectedHead, parents: after.parents, commitSha: after.head, treeSha: after.tree, status: 'succeeded' as const }];
        beforeLaunch();
        await writeFile(join(privateDir, OWNER_FILE), JSON.stringify({ workspaceId: state.workspaceId,
          ownerId: input.owner.ownerId, ownerVersion: input.owner.ownerVersion, planId: input.plan.integrationId,
          targetBase: input.plan.target.baseCommit, steps }) + '\n', { mode: 0o600 });
        return makeHandle(state, 'ready', after.head, steps, after);
      });
      states.set(workspace.workspaceId, state);
      input.onStep?.(result);
      return merge(result);
    } catch (error) {
      const reason = error instanceof IntegrationGitError ? error.reason : 'git_failed';
      return { ...outcome(reason === 'stop_unconfirmed' || reason === 'operation_unknown' ? 'unknown' : 'blocked', reason, workspace, details(error)), steps: workspace.steps };
    }
  }
  return { prepare, merge, cleanup, resume, recoverMerge };
}

export const createIntegrationWorkspace = createIntegrationGitWorkspace;
