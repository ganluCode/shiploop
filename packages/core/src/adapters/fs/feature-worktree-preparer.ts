import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { dirname } from 'node:path';
import type { CommandProcessIdentity, CommandProcessPort } from '../../ports/command-process.js';
import { CommandProcessError } from '../../ports/command-process.js';
import { devNull } from 'node:os';
import { createCommandProcessAdapter } from '../process/command-process.js';
import type { FeatureWorktreePreparer, WorkspacePreparationOutcome } from '../../ports/workspace-preparation.js';
import type { WorkspaceInspector } from '../../ports/workspace-inspector.js';
import { WorkspaceInspectionError } from '../../ports/workspace-inspector.js';
import { validateWorkspaceBaseline } from '../../ports/workspace.js';
import { verifyPreparationDirectoryIdentity } from './preparation-directory-identity.js';
import { redactOutputText } from '../../application/output-redaction.js';
import { deriveObservedRepoIdentity } from './repository-inspector.js';
import { matchesRepositoryIdentity } from './repository-identity.js';
import { deriveRepoIdentity } from '../../ports/repository-inspector.js';

export function createFeatureWorktreePreparer(options: {
  readonly inspector: WorkspaceInspector;
  readonly commandProcess?: CommandProcessPort;
  readonly confirmProcessIdentity: (identity: CommandProcessIdentity) => Promise<{ readonly launchId: string }>;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
}): FeatureWorktreePreparer {
  const processes = options.commandProcess ?? createCommandProcessAdapter();
  return {
    async prepare(binding, rawBaseline, _operationId, admit, checkpoint) {
      const baseline = validateWorkspaceBaseline(rawBaseline);
      const startedAtUtcMs = Date.now();
      let isolated = checkpoint.directoryIdentity !== null, exitCode: number | null = null, signal: string | null = null;
      let persistenceFailed = false;
      let diagnostic: WorkspacePreparationOutcome['diagnostic'];
      function persist(action: () => void) {
        try { action(); } catch (error) { persistenceFailed = true; throw error; }
      }
      async function directoryIdentity() {
        if (await realpath(baseline.canonicalPath) !== baseline.canonicalPath) throw new Error('directory_identity_changed');
        const stat = await lstat(baseline.canonicalPath, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('directory_identity_changed');
        return { device: String(stat.dev), inode: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
      }
      async function assertRecordedDirectoryIdentity() {
        if (!checkpoint.directoryIdentity || !await verifyPreparationDirectoryIdentity(baseline, checkpoint.directoryIdentity)) {
          throw new Error('directory_identity_changed');
        }
      }
      function result() {
        const endedAtUtcMs = Date.now();
        return { startedAtUtcMs, endedAtUtcMs, durationMs: endedAtUtcMs - startedAtUtcMs, exitCode, signal };
      }
      async function verifyBinding() {
        if (binding.id !== baseline.repositoryBindingId || binding.bindingRevision !== baseline.repositoryBindingRevision
          || binding.repoIdentity !== baseline.repoIdentity || binding.gitCommonDir !== baseline.gitCommonDir) {
          throw new Error('repository_binding_mismatch');
        }
        if (await realpath(binding.canonicalPath) !== binding.canonicalPath
          || await realpath(baseline.gitCommonDir) !== baseline.gitCommonDir) throw new Error('source_path_changed');
        if (!matchesRepositoryIdentity(deriveObservedRepoIdentity(baseline.gitCommonDir), baseline.repoIdentity)
          && deriveRepoIdentity(baseline.gitCommonDir) !== baseline.repoIdentity) throw new Error('repo_identity_changed');
      }
      async function git(args: string[], allowed = [0], mutating = false) {
        admit();
        await verifyBinding();
        const previouslyIsolated = isolated;
        // A startup/result exception cannot prove that the supervised group stopped.
        isolated = true;
        const handle = await processes.start({ cwd: binding.canonicalPath,
          argv: ['/usr/bin/git', '--no-pager', '--no-optional-locks', '-c', `core.hooksPath=${devNull}`,
            '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
            '-c', 'protocol.allow=never', ...args],
          environment: { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C',
            GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull,
            GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
          maxInputBytes: 65_536, maxOutputBytes: options.maxOutputBytes ?? 1024 * 1024,
          timeoutMs: options.timeoutMs ?? 30_000 }, async identity => {
            if (mutating) persist(() => checkpoint.recordProcess(identity));
            const receipt = await options.confirmProcessIdentity(identity);
            await verifyBinding();
            admit();
            return receipt;
          });
        const chunks: Buffer[] = [];
        const stderr: Buffer[] = [];
        let stderrBytes = 0;
        let outputFailed = false;
        try { for await (const event of handle.output) {
          if (event.stream === 'stdout') chunks.push(Buffer.from(event.bytes));
          else if (stderrBytes < 4096) { const chunk = Buffer.from(event.bytes).subarray(0, 4096 - stderrBytes); stderr.push(chunk); stderrBytes += chunk.length; }
        } }
        catch { outputFailed = true; await handle.cancel(); }
        const completed = await handle.result;
        exitCode = completed.exitCode; signal = completed.signal;
        diagnostic = { step: args[0] === '-C' ? args[2]! : args[0]!, exitCode, signal,
          stderr: redactOutputText(Buffer.concat(stderr).toString('utf8'), [binding.canonicalPath, baseline.canonicalPath, baseline.gitCommonDir])
            .replace(/https?:\/\/\S+/gi, '[REDACTED_URL]') };
        if (!completed.stop.confirmed || !(await handle.stopped).confirmed) throw new Error('stop_unconfirmed');
        if (mutating) persist(() => checkpoint.recordStop(handle.identity));
        isolated = previouslyIsolated || outputFailed;
        if (outputFailed || completed.reason !== null || completed.droppedOutputBytes !== 0 || signal !== null
          || !allowed.includes(exitCode ?? -1)) throw new Error('git_command_failed');
        return { output: Buffer.concat(chunks).toString('utf8'), exitCode };
      }
      try {
        admit();
        if (checkpoint.unfinishedProcesses.length !== 0) throw new Error('previous_git_stop_unconfirmed');
        if ((await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).output.trim() !== baseline.gitCommonDir) throw new Error('source_common_dir_changed');
        await git(['cat-file', '-e', baseline.baseCommit + '^{commit}']);
        if ((await git(['rev-parse', '--verify', baseline.baseCommit + '^{commit}'])).output.trim() !== baseline.baseCommit) throw new Error('base_commit_mismatch');
        if (checkpoint.directoryIdentity !== null) {
          // Never infer permission from ancestry or an existing branch/directory alone.
          await assertRecordedDirectoryIdentity();
          admit();
          let inspection = await options.inspector.inspect(baseline);
          const head = inspection.repository.headCommit;
          const target = checkpoint.executionBaselineCommit ?? baseline.baseCommit;
          const interruptedFastForward = head === target && checkpoint.integrationIntent?.targetCommit === target
            && checkpoint.integrationIntent.beforeHead === checkpoint.expectedHead;
          if (head !== checkpoint.expectedHead && !interruptedFastForward) throw new Error('unexpected_head');
          const containsTarget = await git(['-C', baseline.canonicalPath, 'merge-base', '--is-ancestor', target, head], [0, 1]);
          if (containsTarget.exitCode !== 0) {
            if (inspection.statusPorcelainBase64 !== '' || inspection.contents.untracked.length || inspection.contents.ignored.length) {
              throw new Error('integration_workspace_dirty');
            }
            if ((await git(['-C', baseline.canonicalPath, 'merge-base', '--is-ancestor', head, target], [0, 1])).exitCode !== 0) {
              throw new Error('integration_branch_diverged');
            }
            if (!checkpoint.recordIntegrationIntent || !checkpoint.recordHead) throw new Error('integration_checkpoint_unavailable');
            persist(() => checkpoint.recordIntegrationIntent!({ beforeHead: head, targetCommit: target }));
            await git(['-C', baseline.canonicalPath, 'merge', '--ff-only', '--no-overwrite-ignore', target], [0], true);
            inspection = await options.inspector.inspect(baseline);
            if (inspection.repository.headCommit !== target) throw new Error('integration_head_mismatch');
            persist(() => checkpoint.recordHead!(target));
          } else if (interruptedFastForward && head !== checkpoint.expectedHead) {
            if (!checkpoint.recordHead) throw new Error('integration_checkpoint_unavailable');
            persist(() => checkpoint.recordHead!(head));
          }
          await assertRecordedDirectoryIdentity();
          admit();
          return { inspection, isolated: false, reason: null, result: result() };
        }
        const occupied = await git(['show-ref', '--verify', '--quiet', 'refs/heads/' + baseline.branch], [0, 1]);
        if (occupied.exitCode === 0) throw new Error('branch_conflict');
        const listing = (await git(['worktree', 'list', '--porcelain', '-z'])).output;
        if (listing.split('\0').includes('worktree ' + baseline.canonicalPath)) throw new Error('registered_path_conflict');
        try { await lstat(baseline.canonicalPath); throw new Error('directory_conflict'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        // A PathService token authorizes the location; recheck aliases immediately before mkdir/Git.
        let ancestor = dirname(baseline.canonicalPath);
        for (;;) {
          try { if (await realpath(ancestor) !== ancestor) throw new Error('preparation_parent_changed'); break; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; ancestor = dirname(ancestor); }
        }
        const sourceHead = (await git(['rev-parse', '--verify', 'HEAD'])).output.trim();
        const symbolic = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], [0, 1]);
        const sourceBranch = symbolic.exitCode === 1 ? 'HEAD' : symbolic.output.trim();
        const sourceBaseline = { ...baseline, canonicalPath: binding.canonicalPath, branch: sourceBranch, baseCommit: sourceHead };
        const inspectSource = () => sourceBranch === 'HEAD' && options.inspector.inspectDetachedSource
          ? options.inspector.inspectDetachedSource(sourceBaseline) : options.inspector.inspect(sourceBaseline);
        const sourceBefore = await inspectSource();
        const refs = (await git(['for-each-ref', '--format=%(refname) %(objectname)'])).output;
        const indexPath = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).output.trim();
        const index = await readFile(indexPath);
        await mkdir(dirname(baseline.canonicalPath), { recursive: true });
        if (await realpath(dirname(baseline.canonicalPath)) !== dirname(baseline.canonicalPath)) throw new Error('preparation_parent_changed');
        admit();
        isolated = true;
        await mkdir(baseline.canonicalPath);
        const createdDirectory = await directoryIdentity();
        persist(() => checkpoint.recordDirectory(createdDirectory));
        await git(['worktree', 'add', '-b', baseline.branch, baseline.canonicalPath, baseline.baseCommit], [0], true);
        const inspection = await options.inspector.inspect(baseline);
        if (inspection.repository.headCommit !== baseline.baseCommit || inspection.statusPorcelainBase64 !== ''
          || inspection.contents.untracked.length > 0 || inspection.contents.ignored.length > 0) throw new Error('created_worktree_not_at_baseline');
        const expectedRefs = (refs + `refs/heads/${baseline.branch} ${baseline.baseCommit}\n`).trim().split('\n').sort();
        const actualRefs = (await git(['for-each-ref', '--format=%(refname) %(objectname)'])).output.trim().split('\n').sort();
        const sourceAfter = await inspectSource();
        if (JSON.stringify(expectedRefs) !== JSON.stringify(actualRefs) || sourceAfter.repository.headCommit !== sourceHead
          || sourceAfter.codeDigest !== sourceBefore.codeDigest || sourceAfter.ignoredDigest !== sourceBefore.ignoredDigest
          || JSON.stringify(sourceAfter.contents) !== JSON.stringify(sourceBefore.contents)
          || !(await readFile(indexPath)).equals(index)) throw new Error('source_protection_changed');
        if (!isDeepStrictEqual(await directoryIdentity(), createdDirectory)) throw new Error('directory_identity_changed');
        admit();
        return { inspection, isolated: false, reason: null, result: result() };
      } catch (error) {
        if (persistenceFailed) throw error;
        if ((error instanceof WorkspaceInspectionError || error instanceof CommandProcessError)
          && error.reason === 'stop_unconfirmed') isolated = true;
        return { inspection: null, isolated, reason: error instanceof WorkspaceInspectionError ? error.reason
          : error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'workspace_preparation_failed', result: result(),
          ...(diagnostic === undefined ? {} : { diagnostic }) };
      }
    },
  };
}
