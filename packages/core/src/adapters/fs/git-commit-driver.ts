import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { devNull } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { CommandProcessError } from '../../ports/command-process.js';
import type { CommandProcessPort, ConfirmCommandProcessIdentity } from '../../ports/command-process.js';
import { GitCommitProcessError } from '../../ports/controlled-git-commit.js';
import type { GitCommitDriver, GitCommitFacts } from '../../ports/controlled-git-commit.js';
import { createCommandProcessAdapter } from '../process/command-process.js';
import { debugEvent, debugSpan } from '../../application/execution-debug.js';

const ENV = Object.freeze({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull,
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_LITERAL_PATHSPECS: '1', GIT_PAGER: 'cat', PAGER: 'cat' });
// Do NOT override core.hooksPath: real configured hooks are part of the trusted-project boundary.
const PREFIX = ['/usr/bin/git', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'protocol.allow=never',
  '-c', 'commit.gpgsign=false'];
const oid = (value: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
// Controlled commits verify the full index twice. Workspace inspection admits up to
// 256 MiB of source; keep room for both passes plus bounded Git metadata/output.
// Each individual command retains its own output cap and rejects dropped bytes.
const MAX_OPERATION_OUTPUT_BYTES = (2 * 256 + 32) * 1024 * 1024;
const REMOTE_PROTOCOLS = ['-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always'];
function invalid(): never { throw new GitCommitProcessError('invalid_git_output', true); }
function decode(bytes: Buffer): string {
  const value = bytes.toString('utf8');
  if (!Buffer.from(value).equals(bytes)) invalid();
  return value;
}
export function createGitCommitDriver(options: {
  readonly processes?: CommandProcessPort;
  readonly confirmProcessIdentity: ConfirmCommandProcessIdentity;
  readonly signal?: AbortSignal;
  readonly observeStop?: (value: { stopConfirmed: boolean; exitCode: number | null;
    signal: string | null; reason: string | null }) => void;
}): GitCommitDriver {
  const processes = options.processes ?? createCommandProcessAdapter();
  return { open(baseline, admit) {
    const deadline = performance.now() + 240_000;
    let calls = 0, outputBytes = 0;
    async function execute(args: readonly string[], stdin?: Uint8Array, identity?: { name: string; email: string }, allowFailure = false,
      maxOutputBytes = 1024 * 1024) {
      admit();
      if (++calls > 1100 || performance.now() >= deadline) throw new GitCommitProcessError('git_budget_exhausted', true);
      if (realpathSync(baseline.canonicalPath) !== baseline.canonicalPath
        || realpathSync(baseline.gitCommonDir) !== baseline.gitCommonDir) throw new GitCommitProcessError('path_changed', true);
      const started = performance.now();
      let handle;
      const remoteRequest = args.includes('ls-remote') || args.includes('push');
      try {
        handle = await processes.start({ argv: [...PREFIX, ...args], cwd: baseline.canonicalPath,
          environment: { ...ENV, ...(identity ? { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
            GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email } : {}) },
          stdin, timeoutMs: Math.max(1, Math.min(remoteRequest ? 60_000 : 30_000, Math.ceil(deadline - performance.now()))),
          maxInputBytes: 65_536, maxOutputBytes }, async identity => {
          const receipt = await options.confirmProcessIdentity(identity);
          // Confirmation can yield; recheck authority before the supervised process is released.
          admit();
          return receipt;
        }, options.signal);
      } catch (error) {
        if (error instanceof CommandProcessError && error.reason === 'stop_unconfirmed') {
          options.observeStop?.({ stopConfirmed: false, exitCode: null, signal: null, reason: 'stop_unconfirmed' });
        }
        if (error instanceof CommandProcessError) throw new GitCommitProcessError(error.reason, error.reason !== 'stop_unconfirmed');
        throw error;
      }
      const chunks: Buffer[] = [];
      let diagnostic = '';
      try {
        for await (const event of handle.output) {
          outputBytes += event.bytes.length;
          if (outputBytes > MAX_OPERATION_OUTPUT_BYTES) await handle.cancel();
          else if (event.stream === 'stdout') chunks.push(Buffer.from(event.bytes));
          else if (diagnostic.length < 8192) diagnostic += Buffer.from(event.bytes).toString('utf8').slice(0, 8192 - diagnostic.length);
        }
      } catch {
        await handle.cancel();
        const confirmed = (await handle.stopped).confirmed;
        options.observeStop?.({ stopConfirmed: confirmed, exitCode: null, signal: null, reason: 'git_output_failed' });
        throw new GitCommitProcessError('git_output_failed', confirmed);
      }
      const result = await handle.result;
      const confirmed = result.stop.confirmed && (await handle.stopped).confirmed;
      const category = /Authentication failed|could not read Username|Permission denied \(publickey\)/i.test(diagnostic) ? 'authentication_failed'
        : /Could not resolve host|Could not resolve hostname/i.test(diagnostic) ? 'dns_failed'
        : /non-fast-forward|fetch first|\[rejected\]/i.test(diagnostic) ? 'remote_rejected'
        : /returned error: (?:429|500|502|503|504)\b|HTTP\/\S+ (?:429|500|502|503|504)\b/i.test(diagnostic) ? 'server_unavailable'
        : /timed out|Failed to connect|Connection reset|Connection refused|Connection closed by|remote end hung up unexpectedly|SSL_ERROR_SYSCALL|early EOF|HTTP\/2 stream .*not closed cleanly|Empty reply from server/i.test(diagnostic) ? 'connection_failed' : result.reason;
      debugEvent('git.process.result', { exitCode: result.exitCode, stopConfirmed: confirmed, signal: result.signal, reason: category });
      options.observeStop?.({ stopConfirmed: confirmed, exitCode: result.exitCode, signal: result.signal, reason: result.reason });
      if (!confirmed) throw new GitCommitProcessError('stop_unconfirmed', false, result.exitCode);
      const reason = result.reason ?? (result.signal !== null ? 'git_signal' : null);
      if (outputBytes > MAX_OPERATION_OUTPUT_BYTES || result.droppedOutputBytes) throw new GitCommitProcessError('output_limit', true, result.exitCode);
      if (!allowFailure && (reason !== null || result.exitCode !== 0)) throw new GitCommitProcessError(reason ?? category ?? 'git_failed', true, result.exitCode);
      return { output: Buffer.concat(chunks), exitCode: result.exitCode,
        durationMs: Math.ceil(performance.now() - started), reason };
    }
    function run(args: readonly string[], stdin?: Uint8Array, identity?: { name: string; email: string }, allowFailure = false,
      maxOutputBytes = 1024 * 1024) {
      const gitOperation = args.find(arg => ['push','ls-remote','commit','commit-tree','merge','rev-parse','status','diff','add','write-tree','show','remote','check-ref-format','merge-base'].includes(arg)) ?? 'local_read';
      return debugSpan('git.command', () => execute(args, stdin, identity, allowFailure, maxOutputBytes), { gitOperation });
    }
    async function output(args: readonly string[]): Promise<string> { return decode((await run(args)).output); }
    async function tree() {
      const value = (await output(['write-tree'])).trim();
      if (!oid(value)) invalid();
      return value;
    }
    const remoteTargets = new Map<string, string>();
    async function remoteTarget(remote: string): Promise<string> {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(remote)) invalid();
      const urls = (await output(['remote', 'get-url', '--push', '--all', remote])).trim().split('\n');
      if (urls.length !== 1 || !urls[0] || urls[0].startsWith('-') || urls[0].includes('\0')) invalid();
      const previous = remoteTargets.get(remote);
      if (previous !== undefined && previous !== urls[0]) throw new GitCommitProcessError('push_remote_changed', true);
      remoteTargets.set(remote, urls[0]);
      return urls[0];
    }
    return {
      remainingBudgetMs: () => Math.max(0, Math.floor(deadline - performance.now())),
      async waitForRetry(waitMs) { await delay(waitMs, undefined, { signal: options.signal }); },
      async branchHead(branch) {
        const ref = `refs/heads/${branch.replace(/^refs\/heads\//, '')}`;
        await run(['check-ref-format', ref]);
        const result = await run(['rev-parse', '--quiet', '--verify', `${ref}^{commit}`], undefined, undefined, true);
        if (result.reason !== null || ![0, 1].includes(result.exitCode ?? -1)) invalid();
        if (result.exitCode === 1) { if (result.output.length) invalid(); return null; }
        const head = decode(result.output).trim();
        if (!oid(head)) invalid();
        return head;
      },
      tree,
      async remoteIdentity(remote) { return createHash('sha256').update(await remoteTarget(remote)).digest('hex'); },
      async remoteHead(remote, branch) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(remote)) invalid();
        const ref = `refs/heads/${branch.replace(/^refs\/heads\//, '')}`;
        await run(['check-ref-format', ref]);
        const lines = (await output([...REMOTE_PROTOCOLS, 'ls-remote', '--heads', '--', await remoteTarget(remote), ref])).trim();
        if (!lines) return null;
        const [sha, name, ...extra] = lines.split(/\s+/);
        if (!oid(sha) || name !== ref || extra.length) invalid();
        return sha;
      },
      async pushCommit(remote, branch, commit) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(remote) || !oid(commit)) invalid();
        const ref = `refs/heads/${branch.replace(/^refs\/heads\//, '')}`;
        await run(['check-ref-format', ref]);
        if ((await output(['rev-parse', 'HEAD'])).trim() !== commit) throw new GitCommitProcessError('push_head_changed', true);
        await run([...REMOTE_PROTOCOLS, 'push', '--porcelain', '--', await remoteTarget(remote), `${commit}:${ref}`]);
      },
      async stagedPaths() {
        const value = await output(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z', 'HEAD', '--']);
        if (!value) return [];
        if (!value.endsWith('\0')) invalid();
        const paths = value.slice(0, -1).split('\0');
        if (paths.some(path => !path)) invalid();
        return paths;
      },
      async unstagedPaths() {
        const tracked = await output(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z', '--']);
        const untracked = await output(['ls-files', '--others', '--exclude-standard', '-z']);
        if ((tracked && !tracked.endsWith('\0')) || (untracked && !untracked.endsWith('\0'))) invalid();
        const paths = [...(tracked ? tracked.slice(0, -1).split('\0') : []), ...(untracked ? untracked.slice(0, -1).split('\0') : [])];
        if (paths.some(path => !path)) invalid();
        return paths;
      },
      async stage(paths) {
        // Existing process protocol caps argv at 256 entries; retain one claim across batches.
        for (let offset = 0; offset < paths.length; offset += 128) {
          await run(['add', '-A', '--', ...paths.slice(offset, offset + 128)]);
        }
      },
      async verifyIndex(entries) {
        const records = await output(['ls-files', '--stage', '-z']);
        if (records && !records.endsWith('\0')) invalid();
        const index = new Map<string, { mode: string; object: string }>();
        for (const record of records ? records.slice(0, -1).split('\0') : []) {
          const match = record.match(/^(\d{6}) ([0-9a-f]+) 0\t([\s\S]+)$/);
          if (!match || !oid(match[2]) || index.has(match[3])) invalid();
          index.set(match[3], { mode: match[1], object: match[2] });
        }
        const objects = new Map<string, number>();
        for (const entry of entries) {
          const staged = index.get(entry.path);
          if (entry.state === 'deleted') {
            if (staged) throw new GitCommitProcessError('index_source_mismatch', true);
          } else {
            if (!staged || staged.mode !== (entry.mode !== null && (entry.mode & 0o111) ? '100755' : '100644')) {
              throw new GitCommitProcessError('index_source_mismatch', true);
            }
            if (entry.sizeBytes === null || !Number.isSafeInteger(entry.sizeBytes)
              || entry.sizeBytes < 0 || entry.sizeBytes > 1024 * 1024) {
              throw new GitCommitProcessError('output_limit', true);
            }
            objects.set(staged.object, entry.sizeBytes);
          }
        }
        // Full-source verification is independent of the staging write set.
        // Bounded batch protocol avoids one process per unchanged repository file.
        const hashes = new Map<string, string>();
        const ids = [...objects.keys()];
        for (let offset = 0; offset < ids.length;) {
          const batch: string[] = [];
          let budget = 0;
          while (offset < ids.length && batch.length < 16) {
            const id = ids[offset]!;
            const size = objects.get(id)! + 128;
            if (batch.length > 0 && budget + size > 1024 * 1024) break;
            batch.push(id); offset++; budget += size;
          }
          const bytes = (await run(['cat-file', '--batch'], Buffer.from(`${batch.join('\n')}\n`), undefined, false,
            Math.max(1024 * 1024, budget))).output;
          let cursor = 0;
          for (const id of batch) {
            const end = bytes.indexOf(10, cursor);
            if (end < 0) invalid();
            const header = decode(bytes.subarray(cursor, end)).match(/^([a-f0-9]{40}|[a-f0-9]{64}) blob (0|[1-9][0-9]*)$/);
            if (!header || header[1] !== id) invalid();
            const size = Number(header[2]);
            cursor = end + 1;
            if (!Number.isSafeInteger(size) || cursor + size >= bytes.length
              || bytes[cursor + size] !== 10) invalid();
            if (size !== objects.get(id)) throw new GitCommitProcessError('index_source_mismatch', true);
            hashes.set(id, createHash('sha256').update(bytes.subarray(cursor, cursor + size)).digest('hex'));
            cursor += size + 1;
          }
          if (cursor !== bytes.length) invalid();
        }
        for (const entry of entries) {
          if (entry.state === 'present' && hashes.get(index.get(entry.path)!.object) !== entry.digest) {
            throw new GitCommitProcessError('index_source_mismatch', true);
          }
        }
      },
      async mergeHeads() {
        const result = await run(['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], undefined, undefined, true);
        if (result.reason !== null || ![0, 1].includes(result.exitCode ?? -1)) invalid();
        if (result.exitCode === 1) { if (result.output.length) invalid(); return []; }
        const head = decode(result.output).trim();
        if (!oid(head)) invalid();
        return [head];
      },
      async facts(commit?: string): Promise<GitCommitFacts> {
        if (commit !== undefined && !oid(commit)) invalid();
        const head = (await output(['rev-parse', '--verify', `${commit ?? 'HEAD'}^{commit}`])).trim();
        if (!oid(head) || (commit !== undefined && head !== commit)) invalid();
        const raw = await output(['cat-file', 'commit', head]);
        const split = raw.indexOf('\n\n');
        if (split < 0) invalid();
        const headers = raw.slice(0, split).split('\n');
        const tree = headers.find(line => line.startsWith('tree '))?.slice(5) ?? '';
        const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice(7));
        if (!oid(tree) || parents.some(parent => !oid(parent))) invalid();
        function person(key: string) {
          const match = headers.find(line => line.startsWith(`${key} `))?.match(/^[a-z]+ (.+) <([^>]*)> \d+ [+-]\d{4}$/);
          if (!match) return invalid();
          return { name: match[1], email: match[2] };
        }
        return { head, tree, parents, message: raw.slice(split + 2), author: person('author'), committer: person('committer') };
      },
      async isAncestor(ancestor, descendant) {
        if (!oid(ancestor) || !oid(descendant)) invalid();
        const result = await run(['merge-base', '--is-ancestor', ancestor, descendant], undefined, undefined, true);
        if (result.reason !== null || (result.exitCode !== 0 && result.exitCode !== 1) || result.output.length) invalid();
        return result.exitCode === 0;
      },
      async mergeBase(left, right) {
        if (!oid(left) || !oid(right)) invalid();
        const result = await run(['merge-base', left, right], undefined, undefined, true);
        if (result.reason !== null || (result.exitCode !== 0 && result.exitCode !== 1)) invalid();
        if (result.exitCode === 1) { if (result.output.length) invalid(); return null; }
        const value = decode(result.output).trim();
        if (!oid(value)) invalid();
        return value;
      },
      async unmergedPaths() {
        const value = await output(['diff', '--name-only', '--diff-filter=U', '-z']);
        if (!value) return [];
        if (!value.endsWith('\0')) invalid();
        const paths = value.slice(0, -1).split('\0');
        if (paths.some(path => !path)) invalid();
        return paths;
      },
      async commit(message, identity) {
        const result = await run(['commit', '--no-gpg-sign', '--cleanup=verbatim', '--file=-'], Buffer.from(message), identity, true);
        return { exitCode: result.exitCode, durationMs: result.durationMs, reason: result.reason };
      },
    };
  } };
}
