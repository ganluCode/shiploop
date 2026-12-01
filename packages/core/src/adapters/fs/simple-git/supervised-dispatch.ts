import { simpleGit } from 'simple-git';
import type { CommandProcessHandle, CommandProcessPort, CommandProcessRequest, ConfirmCommandProcessIdentity } from '../../../ports/command-process.js';
import { GitCommitProcessError } from '../../../ports/controlled-git-commit.js';

/**
 * simple-git 3.30.0 has no public spawn replacement. Its outputHandler runs AFTER
 * spawn and cannot implement our durable launch handshake. Replace the local
 * instance's task dispatcher instead, before submitting any task. Never expose
 * this instance (or raw/options/config) outside trusted adapter code.
 *
 * Only the raw command builder is used here: byte parsing and process lifecycle
 * remain owned by the existing driver/Port. In particular, do not feed binary
 * index data through simple-git's UTF-8 raw parser or its unbounded collectors.
 * This private seam is version-pinned and must fail closed on API drift.
 */
export async function dispatchSupervisedGit(request: CommandProcessRequest, processes: CommandProcessPort,
  confirm: ConfirmCommandProcessIdentity, signal?: AbortSignal): Promise<CommandProcessHandle> {
  const git = simpleGit({ baseDir: request.cwd, binary: '/usr/bin/git', maxConcurrentProcesses: 1 });
  if (!('_runTask' in git) || typeof git._runTask !== 'function') {
    throw new GitCommitProcessError('simple_git_api_changed', true);
  }
  let handle: CommandProcessHandle | undefined;
  let dispatched = false;
  Object.defineProperty(git, '_runTask', { value: async (task: unknown) => {
    if (dispatched || !task || typeof task !== 'object' || !('commands' in task)
      || !Array.isArray(task.commands) || task.commands.length !== request.argv.length - 1
      || task.commands.some((arg: unknown, index: number) => arg !== request.argv[index + 1])) {
      throw new GitCommitProcessError('simple_git_api_changed', true);
    }
    dispatched = true;
    handle = await processes.start(request, confirm, signal);
    return '';
  } });
  await git.raw(request.argv.slice(1));
  if (!handle) throw new GitCommitProcessError('simple_git_api_changed', true);
  return handle;
}
