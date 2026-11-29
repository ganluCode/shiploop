/** Attempt-scoped workspace checks. Inspection is injected by trusted Core assembly. */
import { isAbsolute, normalize, resolve } from 'node:path';
import { stableStringify } from '../ports/feature-plan.js';
import { RuntimeError, validateRuntimeExecutionRequest } from '../ports/runtime-execution.js';
import type { RuntimeExecutionRequest } from '../ports/runtime-execution.js';
import type { VerifiedWorkWorkspace, WorkResourceIdentity, WorkWorkspaceAuthority } from '../ports/work-resources.js';
import { validateWorkResourceIdentity } from '../ports/work-resources.js';
import type { PreparationDirectoryIdentity } from '../ports/workspace-preparation.js';

export interface HarnessWorkspaceInspection {
  readonly canonicalPath: string;
  readonly gitCommonDir: string | null;
  readonly repoIdentity: string;
  readonly branch: string;
  readonly directoryIdentity: PreparationDirectoryIdentity;
}
export interface HarnessWorkspaceOptions {
  /** Core-approved request for this Attempt, not a Runtime-provided echo. */
  readonly request: unknown;
  readonly identity: WorkResourceIdentity;
  readonly workspace: VerifiedWorkWorkspace;
  readonly authority: WorkWorkspaceAuthority;
  readonly workspaceRoots: Readonly<Record<string, string>>;
  readonly expectedBranch: string;
  /** Must realpath/lstat the directory and inspect repository/branch without writes. */
  readonly inspect: (path: string) => Promise<HarnessWorkspaceInspection>;
  /** Read current fenced authorization. Revocation/expiry must reject, never echo a cache. */
  readonly currentRequest: (identity: WorkResourceIdentity) => Promise<unknown>;
}
function deny(reason: string): never { throw new RuntimeError('permission', reason); }
function snapshot<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (v: unknown) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(copy); return copy;
}
export function createHarnessWorkspaceGuard(options: HarnessWorkspaceOptions) {
  const approved = snapshot(validateRuntimeExecutionRequest(options.request));
  const identity = snapshot(validateWorkResourceIdentity(options.identity));
  const token = options.workspace;
  const inspectToken = options.authority.inspect.bind(options.authority);
  const verify = options.authority.verify.bind(options.authority);
  let workspace: VerifiedWorkWorkspace;
  try { workspace = snapshot(inspectToken(token)); } catch { deny('preparation_workspace_unverified'); }
  const roots = snapshot(options.workspaceRoots);
  const branch = options.expectedBranch;
  const inspect = options.inspect;
  const current = options.currentRequest;
  const same = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);
  if (approved.identity.purpose !== 'work' || !same(identity, { projectId: approved.projectId,
    attemptId: approved.identity.attemptId, owner: approved.owner.principalId,
    hostInstanceId: approved.owner.hostInstanceId, executionVersion: approved.executionVersion })
    || workspace.binding.projectId !== approved.projectId) deny('preparation_identity_drift');
  const root = Object.hasOwn(roots, approved.cwd.root) ? roots[approved.cwd.root] : undefined;
  if (!root || !isAbsolute(root) || normalize(root) !== root || root.split('/').includes('..')
    || resolve(root, approved.cwd.relativePath) !== workspace.canonicalPath
    || !branch || typeof inspect !== 'function' || typeof current !== 'function') deny('preparation_workspace_invalid');
  let directory: PreparationDirectoryIdentity | undefined;
  return {
    cwd: workspace.canonicalPath,
    async check(request: RuntimeExecutionRequest, cwd: string) {
      if (!same(approved, request)) deny('preparation_identity_drift');
      if (cwd !== workspace.canonicalPath) deny('preparation_workspace_drift');
      let fresh: VerifiedWorkWorkspace;
      let observed: HarnessWorkspaceInspection;
      try {
        if (!same(snapshot(inspectToken(token)), workspace)) deny('preparation_workspace_drift');
        fresh = snapshot(inspectToken(await verify(workspace.binding, cwd)));
        observed = snapshot(await inspect(cwd));
      } catch { deny('preparation_workspace_check_failed'); }
      if (!same(fresh, workspace) || observed.canonicalPath !== cwd || observed.gitCommonDir !== workspace.binding.gitCommonDir
        || !observed.gitCommonDir || observed.repoIdentity !== workspace.binding.repoIdentity) deny('preparation_workspace_drift');
      if (observed.branch !== branch) deny('preparation_branch_drift');
      const d = observed.directoryIdentity;
      if (!d || [d.device, d.inode, d.birthtimeNs].some(v => typeof v !== 'string' || !v)) deny('preparation_workspace_check_failed');
      if (directory && !same(directory, d)) deny('preparation_directory_drift');
      directory ??= snapshot(d);
      try {
        if (!same(approved, validateRuntimeExecutionRequest(await current(identity)))) deny('preparation_identity_drift');
      } catch { deny('preparation_authorization_drift'); }
    },
  };
}
