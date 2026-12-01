import type { FeatureWorktreePreparer } from '../../../ports/workspace-preparation.js';
import type { IntegrationWorkspaceAdapter } from '../../../ports/integration-workspace.js';
import type { CommandProcessPort, CommandProcessResult } from '../../../ports/command-process.js';
import { CommandProcessError } from '../../../ports/command-process.js';
import { createCommandProcessAdapter } from '../../process/command-process.js';
import { createFeatureWorktreePreparer } from '../feature-worktree-preparer.js';
import { createFeatureWorktreeCleaner } from '../feature-worktree-cleaner.js';
import { createIntegrationGitWorkspace } from '../integration-git-workspace.js';
import { createWorkspaceInspector } from '../workspace-inspector.js';
import { dispatchSupervisedGit } from './supervised-dispatch.js';

export function createSimpleGitWorkspaceInspector(options: Parameters<typeof createWorkspaceInspector>[0]): ReturnType<typeof createWorkspaceInspector> {
  return createWorkspaceInspector({ ...options, processes: createSimpleGitWorkspaceProcess(options.processes) });
}

/** Preserve byte output, confirmation, cancellation and stop evidence across simple-git. */
export function createSimpleGitWorkspaceProcess(processes: CommandProcessPort = createCommandProcessAdapter()): CommandProcessPort {
  return { async start(request, confirm, signal) {
    let handle;
    try { handle = await dispatchSupervisedGit(request, processes, confirm, signal); }
    catch (error) {
      if (error instanceof CommandProcessError) throw error;
      // No receipt proves the trusted transport did not launch Git.
      throw new CommandProcessError('stop_unconfirmed');
    }
    const cancel = () => handle.cancel().catch(() => ({ accepted: false }));
    const stopped = handle.stopped.catch(() => ({ confirmed: false }));
    const result = handle.result.then((value): CommandProcessResult => ({ ...value,
      reason: value.reason ?? (value.exitCode === null && value.signal === null ? 'supervisor_lost' : null),
    }), async (): Promise<CommandProcessResult> => {
      await cancel();
      return { exitCode: null, signal: null, reason: 'supervisor_lost', outputBytes: 0,
        droppedOutputBytes: 0, stop: { confirmed: false } };
    });
    return { ...handle, cancel, stopped, result };
  } };
}

/** Explicit trusted entries; business protocols and durable checkpoints stay in the shared adapters. */
export function createSimpleGitFeatureWorktreePreparer(options: Parameters<typeof createFeatureWorktreePreparer>[0]): FeatureWorktreePreparer {
  return createFeatureWorktreePreparer({ ...options, commandProcess: createSimpleGitWorkspaceProcess(options.commandProcess) });
}

export function createSimpleGitFeatureWorktreeCleaner(options: Parameters<typeof createFeatureWorktreeCleaner>[0]): ReturnType<typeof createFeatureWorktreeCleaner> {
  return createFeatureWorktreeCleaner({ ...options, commandProcess: createSimpleGitWorkspaceProcess(options.commandProcess) });
}

export function createSimpleGitIntegrationWorkspace(options: Parameters<typeof createIntegrationGitWorkspace>[0]): IntegrationWorkspaceAdapter {
  return createIntegrationGitWorkspace({ ...options, commandProcess: createSimpleGitWorkspaceProcess(options.commandProcess) });
}
