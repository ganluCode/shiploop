import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { isAbsolute } from 'node:path';
import type { CommandProcessPort, ConfirmCommandProcessIdentity } from '../../../ports/command-process.js';
import { CommandProcessError } from '../../../ports/command-process.js';
import { GitCommitProcessError } from '../../../ports/controlled-git-commit.js';
import { validateWorkspaceBaseline, type WorkspaceBaseline } from '../../../ports/workspace.js';
import { deriveObservedRepoIdentity } from '../repository-inspector.js';
import { matchesRepositoryIdentity } from '../repository-identity.js';
import { repositoryFence } from './git-commit-driver.js';
import { createSimpleGitWorkspaceProcess } from './workspace-adapters.js';

/** Trusted Core context, never accepted from a Host/Runtime Git payload. */
export interface WorkspaceGitOperation {
  readonly commandId: string;
  readonly operationId: string;
  admit(): void;
  readonly signal?: AbortSignal;
}
export interface WorkspaceFetchAuthorization {
  readonly remote: string;
  /** Frozen fetch URL digest confirmed by the existing authorization layer. */
  readonly remoteIdentity: string;
  readonly commit: string;
}
export interface WorkspaceGitProcessEvidence {
  readonly launchId: string;
  readonly exitCode: number | null;
  readonly stopConfirmed: boolean;
  readonly signal: string | null;
  readonly reason: string | null;
}
export interface WorkspaceGitCommandResult {
  readonly commandId: string;
  readonly operationId: string;
  readonly operation: string;
  readonly output: string;
  /** Process facts only; Core still owns durable operation/receipt success. */
  readonly processes: readonly WorkspaceGitProcessEvidence[];
}
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ENV = Object.freeze({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull,
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_PAGER: 'cat', PAGER: 'cat' });

/** Bounded typed commands for trusted assembly; never exposes raw argv/config to business Ports. */
export function createSimpleGitWorkspaceCommands(options: {
  readonly baseline: WorkspaceBaseline;
  readonly processes: CommandProcessPort;
  readonly confirmProcessIdentity: ConfirmCommandProcessIdentity;
}) {
  const baseline = Object.freeze({ ...validateWorkspaceBaseline(options.baseline) });
  const fence = repositoryFence(baseline);
  const processes = createSimpleGitWorkspaceProcess(options.processes);
  const confirm = options.confirmProcessIdentity;
  function verify() {
    fence();
    if (!matchesRepositoryIdentity(deriveObservedRepoIdentity(baseline.gitCommonDir), baseline.repoIdentity)) {
      throw new GitCommitProcessError('repo_identity_changed', true);
    }
  }
  function invalid(reason = 'invalid_git_output'): never { throw new GitCommitProcessError(reason, true); }
  function decode(bytes: Buffer): string {
    const value = bytes.toString('utf8');
    if (!Buffer.from(value).equals(bytes)) invalid();
    return value;
  }
  async function perform(operation: WorkspaceGitOperation, kind: string,
    work: (run: (args: readonly string[], allowed?: readonly number[]) => Promise<{ output: string; exitCode: number | null }>) => Promise<string>): Promise<WorkspaceGitCommandResult> {
    const { commandId, operationId, admit, signal } = operation;
    const evidence: WorkspaceGitProcessEvidence[] = [];
    try {
      if (![commandId, operationId].every(value => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value))
        || typeof admit !== 'function') invalid('invalid_operation_context');
      const output = await work(async (args, allowed = [0]) => {
        admit(); verify();
        if (signal?.aborted) invalid('cancelled');
        let evidenceIndex = -1;
        const handle = await processes.start({ cwd: baseline.canonicalPath,
          argv: ['/usr/bin/git', '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false',
            '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'protocol.allow=never', ...args],
          environment: ENV, timeoutMs: args.includes('fetch') ? 60_000 : 30_000,
          maxOutputBytes: 1024 * 1024, maxInputBytes: 65_536 }, async identity => {
          evidenceIndex = evidence.length;
          evidence.push({ launchId: identity.launchId, exitCode: null, signal: null, reason: null, stopConfirmed: false });
          const receipt = await confirm(identity);
          admit(); verify();
          if (signal?.aborted) invalid('cancelled');
          return receipt;
        }, signal);
        const chunks: Buffer[] = [];
        let count = 0, outputFailed = false;
        try {
          for await (const event of handle.output) {
            count += event.bytes.byteLength;
            if (count > 1024 * 1024) { outputFailed = true; await handle.cancel(); }
            else if (event.stream === 'stdout') chunks.push(Buffer.from(event.bytes));
          }
        } catch { outputFailed = true; await handle.cancel(); }
        const result = await handle.result;
        const stopConfirmed = result.stop.confirmed && (await handle.stopped).confirmed;
        evidence[evidenceIndex] = { launchId: handle.identity.launchId, exitCode: result.exitCode,
          signal: result.signal, reason: result.reason, stopConfirmed };
        if (!stopConfirmed) throw new GitCommitProcessError('stop_unconfirmed', false, result.exitCode);
        if (outputFailed || result.droppedOutputBytes) throw new GitCommitProcessError('output_limit', true, result.exitCode);
        if (result.reason !== null || result.signal !== null || !allowed.includes(result.exitCode ?? -1)) {
          throw new GitCommitProcessError(result.reason ?? 'git_failed', true, result.exitCode);
        }
        verify();
        return { output: decode(Buffer.concat(chunks)), exitCode: result.exitCode };
      });
      return { commandId, operationId, operation: kind, output, processes: evidence };
    } catch (error) {
      const failure = error instanceof GitCommitProcessError ? error : error instanceof CommandProcessError
        ? new GitCommitProcessError(error.reason, error.reason !== 'stop_unconfirmed') : new GitCommitProcessError('git_failed', true);
      throw Object.assign(failure, { commandId, operationId, operation: kind, processes: evidence });
    }
  }
  return {
    status: (operation: WorkspaceGitOperation) => perform(operation, 'status', async run => {
      const { output } = await run(['status', '--porcelain=v1', '-z']);
      if (output && !output.endsWith('\0')) invalid();
      return output;
    }),
    head: (operation: WorkspaceGitOperation) => perform(operation, 'head', async run => {
      const { output } = await run(['rev-parse', '--verify', 'HEAD^{commit}']);
      if (!OID.test(output.trim())) invalid();
      return output;
    }),
    branch: (operation: WorkspaceGitOperation) => perform(operation, 'branch', async run => {
      const result = await run(['symbolic-ref', '--quiet', '--short', 'HEAD'], [0, 1]);
      if (result.exitCode === 1 && result.output !== '') invalid();
      return result.output;
    }),
    worktrees: (operation: WorkspaceGitOperation) => perform(operation, 'worktrees', async run => {
      const { output } = await run(['worktree', 'list', '--porcelain', '-z']);
      if (!output.endsWith('\0')) invalid();
      return output;
    }),
    log: (operation: WorkspaceGitOperation, commit: string, limit: number) => perform(operation, 'log', async run => {
      if (!OID.test(commit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) invalid('invalid_log_input');
      const { output } = await run(['log', '--no-show-signature', '--format=%H', `--max-count=${limit}`, commit, '--']);
      const ids = output.trim().split('\n');
      if (ids[0] !== commit || ids.length > limit || ids.some(id => !OID.test(id))) invalid();
      return output;
    }),
    diff: (operation: WorkspaceGitOperation, before: string, after: string) => perform(operation, 'diff', async run => {
      if (!OID.test(before) || !OID.test(after)) invalid('invalid_diff_input');
      const { output } = await run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', before, after, '--']);
      if (output && !output.endsWith('\0')) invalid();
      return output;
    }),
    fetchObject: (operation: WorkspaceGitOperation, input: WorkspaceFetchAuthorization) => {
      const authorization = { ...input };
      return perform(operation, 'fetch', async run => {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(authorization.remote)
          || !/^[a-f0-9]{64}$/.test(authorization.remoteIdentity) || !OID.test(authorization.commit)) invalid('invalid_fetch_authorization');
        const { output: raw } = await run(['remote', 'get-url', '--all', authorization.remote]);
        const url = raw.trim();
        if (!url || /[\0\r\n]/.test(url) || url.startsWith('-') || url.includes('::')
          || !(isAbsolute(url) || /^(?:https|ssh|file):\/\//.test(url) || /^[\w.-]+@[\w.-]+:[^\s]+$/.test(url))) invalid('invalid_fetch_remote');
        if (createHash('sha256').update(url).digest('hex') !== authorization.remoteIdentity) invalid('fetch_remote_changed');
        // Snapshot only facts protected by fetch; object storage may grow, refs/FETCH_HEAD must not move.
        const indexPath = (await run(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).output.trim();
        const snapshot = async () => JSON.stringify([
          (await run(['for-each-ref', '--format=%(refname) %(objectname)'])).output,
          (await run(['rev-parse', '--verify', 'HEAD'])).output,
          (await run(['symbolic-ref', '--quiet', 'HEAD'], [0, 1])).output,
          (await run(['status', '--porcelain=v1', '-z'])).output,
          createHash('sha256').update(readFileSync(indexPath)).digest('hex'),
        ]);
        const before = await snapshot();
        await run(['-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always',
          'fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--refmap=',
          '--', url, authorization.commit]);
        const { output } = await run(['rev-parse', '--verify', `${authorization.commit}^{commit}`]);
        if (output.trim() !== authorization.commit) invalid('fetch_commit_mismatch');
        if (await snapshot() !== before) invalid('source_changed');
        return output;
      });
    },
  };
}
