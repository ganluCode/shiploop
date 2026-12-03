import { validationError } from '../../ports/validation.js';
import { createCommandProcessAdapter } from '../process/command-process.js';
import { createGitCommitDriver } from './git-commit-driver.js';
import { createFeatureWorktreePreparer } from './feature-worktree-preparer.js';
import { createFeatureWorktreeCleaner } from './feature-worktree-cleaner.js';
import { createFeatureWorktreeDiscarder } from './feature-worktree-discarder.js';
import { createPlanningSnapshotWorktreePreparer } from './planning-snapshot-workspace.js';
import { createIntegrationGitWorkspace } from './integration-git-workspace.js';
import { createWorkspaceInspector } from './workspace-inspector.js';
import { createSimpleGitCommitDriver } from './simple-git/git-commit-driver.js';
import {
  createSimpleGitFeatureWorktreePreparer, createSimpleGitFeatureWorktreeCleaner,
  createSimpleGitIntegrationWorkspace, createSimpleGitWorkspaceInspector, createSimpleGitWorkspaceProcess,
} from './simple-git/workspace-adapters.js';

export type GitImplementation = 'filesystem' | 'simple-git';

/** Adapter-layer dependency only. No SDK types escape through business Ports. */
export interface TrustedGitAdapters {
  readonly createGitCommitDriver: typeof createGitCommitDriver;
  readonly createFeatureWorktreePreparer: typeof createFeatureWorktreePreparer;
  readonly createFeatureWorktreeCleaner: typeof createFeatureWorktreeCleaner;
  readonly createFeatureWorktreeDiscarder: typeof createFeatureWorktreeDiscarder;
  readonly createPlanningSnapshotWorktreePreparer: typeof createPlanningSnapshotWorktreePreparer;
  readonly createIntegrationGitWorkspace: typeof createIntegrationGitWorkspace;
  readonly createWorkspaceInspector: typeof createWorkspaceInspector;
}

const filesystem: TrustedGitAdapters = Object.freeze({
  createGitCommitDriver, createFeatureWorktreePreparer, createFeatureWorktreeCleaner,
  createFeatureWorktreeDiscarder, createPlanningSnapshotWorktreePreparer,
  createIntegrationGitWorkspace, createWorkspaceInspector,
});
const simpleGit: TrustedGitAdapters = Object.freeze<TrustedGitAdapters>({
  createGitCommitDriver: options => createSimpleGitCommitDriver({ ...options,
    processes: options.processes ?? createCommandProcessAdapter() }),
  createFeatureWorktreePreparer: createSimpleGitFeatureWorktreePreparer,
  createFeatureWorktreeCleaner: createSimpleGitFeatureWorktreeCleaner,
  createFeatureWorktreeDiscarder: options => createFeatureWorktreeDiscarder({ ...options,
    commandProcess: createSimpleGitWorkspaceProcess(options.commandProcess) }),
  createPlanningSnapshotWorktreePreparer: options => createPlanningSnapshotWorktreePreparer({ ...options,
    commandProcess: createSimpleGitWorkspaceProcess(options.commandProcess) }),
  createIntegrationGitWorkspace: createSimpleGitIntegrationWorkspace,
  createWorkspaceInspector: createSimpleGitWorkspaceInspector,
});

/** Static allowlist, checked before data-root resolution or any adapter I/O. */
export function selectTrustedGitAdapters(value: unknown = undefined): TrustedGitAdapters {
  if (value === undefined || value === 'filesystem') return filesystem;
  if (value === 'simple-git') return simpleGit;
  throw validationError({ operation: 'CoreApplication.open' }, 'gitImplementation', 'filesystem_or_simple_git');
}
