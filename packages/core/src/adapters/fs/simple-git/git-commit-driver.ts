import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CommandProcessPort, CommandProcessResult } from '../../../ports/command-process.js';
import { CommandProcessError } from '../../../ports/command-process.js';
import { GitCommitProcessError } from '../../../ports/controlled-git-commit.js';
import type { GitCommitDriver } from '../../../ports/controlled-git-commit.js';
import { validateConfirmedGitIdentity } from '../../../ports/delivery-policy.js';
import type { WorkspaceBaseline } from '../../../ports/workspace.js';
import { createGitCommitDriver } from '../git-commit-driver.js';
import { dispatchSupervisedGit } from './supervised-dispatch.js';

/** Trusted static dependencies only; no Host/Runtime payload or simple-git options. */
type SimpleGitCommitDriverOptions = Omit<Parameters<typeof createGitCommitDriver>[0], 'processes'> & {
  readonly processes: CommandProcessPort;
};

export function repositoryFence(baseline: WorkspaceBaseline): () => void {
  let initial: string | undefined;
  return () => {
    try {
      if (realpathSync(baseline.canonicalPath) !== baseline.canonicalPath
        || realpathSync(baseline.gitCommonDir) !== baseline.gitCommonDir) throw new Error();
      const dotGit = join(baseline.canonicalPath, '.git');
      const entry = lstatSync(dotGit);
      if (entry.isSymbolicLink()) throw new Error();
      let gitDir = dotGit;
      if (entry.isFile()) {
        if (entry.size > 4096) throw new Error();
        const pointer = readFileSync(dotGit, 'utf8').match(/^gitdir: ([^\0\r\n]+)\n?$/);
        if (!pointer) throw new Error();
        gitDir = realpathSync(resolve(baseline.canonicalPath, pointer[1]));
      } else if (!entry.isDirectory()) throw new Error();
      const commonFile = join(gitDir, 'commondir');
      let commonDir = gitDir;
      if (existsSync(commonFile)) {
        if (statSync(commonFile).size > 4096) throw new Error();
        const pointer = readFileSync(commonFile, 'utf8').match(/^([^\0\r\n]+)\n?$/);
        if (!pointer) throw new Error();
        commonDir = realpathSync(resolve(dirname(commonFile), pointer[1]));
      }
      if (commonDir !== baseline.gitCommonDir) throw new Error();
      const signature = JSON.stringify([baseline.canonicalPath, dotGit, gitDir, commonDir].map(path => {
        const stat = statSync(path);
        return [path, stat.dev, stat.ino];
      }));
      if (initial !== undefined && signature !== initial) throw new Error();
      initial = signature;
    } catch { throw new GitCommitProcessError('path_changed', true); }
  };
}

/** Explicit trusted assembly entry; the default filesystem factory is unchanged. */
export function createSimpleGitCommitDriver(options: SimpleGitCommitDriverOptions): GitCommitDriver {
  // Copy dependencies so later mutation of an assembly object cannot retarget a session.
  const { processes, confirmProcessIdentity, signal, observeStop } = options;
  if (!processes || typeof processes.start !== 'function' || typeof confirmProcessIdentity !== 'function') {
    throw new GitCommitProcessError('invalid_adapter_dependencies', true);
  }
  return { open(inputBaseline, admit) {
    const baseline = Object.freeze({ ...inputBaseline });
    const verifyRepository = repositoryFence(baseline);
    const supervised: CommandProcessPort = { async start(request, confirm, abort) {
      verifyRepository();
      let handle;
      try {
        handle = await dispatchSupervisedGit(request, processes, async identity => {
          const receipt = await confirm(identity);
          verifyRepository();
          return receipt;
        }, abort);
      } catch (error) {
        if (error instanceof CommandProcessError || error instanceof GitCommitProcessError) throw error;
        // A rejected trusted transport without a stop receipt cannot prove no process exists.
        observeStop?.({ stopConfirmed: false, exitCode: null, signal: null, reason: 'supervisor_lost' });
        throw new GitCommitProcessError('supervisor_lost', false);
      }
      const stopped = handle.stopped.catch(() => ({ confirmed: false }));
      const cancel = () => handle.cancel().catch(() => ({ accepted: false }));
      // Attach rejection handlers immediately, while the driver consumes output.
      const result = handle.result.then((value): CommandProcessResult => ({ ...value,
        reason: value.reason ?? (value.exitCode === null && value.signal === null ? 'supervisor_lost' : null),
      }), async (): Promise<CommandProcessResult> => {
        await cancel();
        return { exitCode: null, signal: null, reason: 'supervisor_lost', outputBytes: 0,
          droppedOutputBytes: 0, stop: { confirmed: false } };
      });
      return { ...handle, result, stopped, cancel };
    } };
    const session = createGitCommitDriver({ processes: supervised, confirmProcessIdentity, signal, observeStop })
      .open(baseline, () => { admit(); verifyRepository(); });
    return { ...session, async stage(paths) {
      for (const path of paths) {
        const parts = path.split('/');
        if (!path || path.includes('\0') || parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
          throw new GitCommitProcessError('invalid_stage_path', true);
        }
        let current = baseline.canonicalPath;
        for (let i = 0; i < parts.length; i++) {
          current = join(current, parts[i]);
          try {
            const entry = lstatSync(current);
            if (i === parts.length - 1 ? entry.isDirectory() : !entry.isDirectory() || entry.isSymbolicLink()) {
              throw new GitCommitProcessError('invalid_stage_path', true);
            }
          } catch (error) {
            if (error instanceof GitCommitProcessError) throw error;
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
            break; // A deleted tracked file or a removed parent is still an exact path.
          }
        }
      }
      return session.stage(paths);
    }, async commit(message, identity) {
      let confirmed;
      try { confirmed = validateConfirmedGitIdentity(identity, { operation: 'SimpleGit.commit' }, 'identity'); }
      catch { throw new GitCommitProcessError('invalid_git_identity', true); }
      return session.commit(message, confirmed);
    } };
  } };
}
