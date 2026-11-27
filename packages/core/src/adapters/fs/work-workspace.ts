import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { RepositoryBindingRecord } from '../../ports/state-store.js';
import type { RepositoryInspector } from '../../ports/repository-inspector.js';
import type { WorkWorkspaceAuthority, VerifiedWorkWorkspace } from '../../ports/work-resources.js';
import { StorageError } from '../../ports/errors.js';
import type { PathService } from '../../ports/path-service.js';
import type { PreparationWorkspaceAuthority } from '../../ports/workspace-preparation.js';
import { createRepositoryInspector } from './repository-inspector.js';

/** Explicit roots are trusted assembly policy, not Planner or command arguments. */
export function createWorkWorkspaceAuthority(options: {
  readonly authorizedRoots: readonly string[];
  readonly inspector?: RepositoryInspector;
  readonly planningInspectorForBinding?: (binding: RepositoryBindingRecord) => RepositoryInspector;
  readonly preparationPaths?: PathService;
}): PreparationWorkspaceAuthority {
  const tokens = new WeakSet<object>();
  const inspector = options.inspector ?? createRepositoryInspector();
  const roots = options.authorizedRoots.map(root => {
    if (!isAbsolute(root) || root === sep || root.split(sep).includes('..')) throw new TypeError('Invalid Work authorization root');
    return realpathSync(root);
  });
  const inside = (root: string, path: string) => {
    const suffix = relative(root, path);
    return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`));
  };
  const issue = (binding: RepositoryBindingRecord, canonicalPath: string, authorizedRoot: string) => {
    const token: VerifiedWorkWorkspace = Object.freeze({ binding: Object.freeze({ ...binding }), authorizedRoot, canonicalPath,
      resourceKey: `workspace:${createHash('sha256').update(JSON.stringify([binding.repoIdentity, canonicalPath])).digest('hex')}` });
    tokens.add(token);
    return token;
  };
  const verify = async (binding: RepositoryBindingRecord, input: unknown, activeInspector: RepositoryInspector) => {
    if (typeof input !== 'string' || !isAbsolute(input) || input.split(sep).includes('..') || /[\0-\x1f\x7f]/.test(input)) {
      throw new StorageError('validation', 'WorkWorkspace.verify', 'Invalid workspace path');
    }
    const canonicalPath = realpathSync(input);
    // A registered source path is authorized only for that binding; all other paths need an authorized root.
    const authorizedRoot = roots.find(root => inside(root, canonicalPath))
      ?? (canonicalPath === binding.canonicalPath ? canonicalPath : undefined);
    if (!authorizedRoot) throw new StorageError('ownership', 'WorkWorkspace.verify', 'Workspace outside authorized roots');
    const inspected = await activeInspector.inspect(canonicalPath);
    if (inspected.canonicalPath !== canonicalPath || inspected.repoIdentity !== binding.repoIdentity
      || inspected.gitCommonDir !== binding.gitCommonDir) {
      throw new StorageError('ownership', 'WorkWorkspace.verify', 'Workspace repository identity mismatch', {
        details: { reason: 'workspace_repository_identity_mismatch' },
      });
    }
    return issue(binding, canonicalPath, authorizedRoot);
  };
  const verifyPlanning = (binding: RepositoryBindingRecord, input: string) =>
    verify(binding, input, options.planningInspectorForBinding?.(binding) ?? inspector);
  return {
    verifyPlanning,
    async verifyPreparation(binding, featureId) {
      if (!options.preparationPaths) throw new StorageError('validation', 'WorkWorkspace.prepare', 'Preparation PathService is not assembled');
      const source = await this.verify(binding, binding.canonicalPath);
      const target = await options.preparationPaths.locateProjectResource({ projectId: binding.projectId },
        { type: 'feature_worktree_directory', featureId });
      const authorizedRoot = roots.find(root => inside(root, target.absolutePath));
      if (!authorizedRoot || source.binding.projectId !== target.projectId) {
        throw new StorageError('ownership', 'WorkWorkspace.prepare', 'Preparation path outside authorized roots');
      }
      // 首次 planning claim 发生在 Feature worktree 创建之前。此处只核验
      // PathService 给出的目标路径和授权根；真实目录身份由 workspace
      // preparation 创建后，再通过 verify(realpath) 复核。
      return issue(binding, target.absolutePath, authorizedRoot);
    },
    async locatePlanningWorkspace(binding, featureId) {
      if (!options.preparationPaths) throw new StorageError('validation', 'WorkWorkspace.locatePlanning', 'Preparation PathService is not assembled');
      /* 先核对源仓库身份（与 verifyPreparation 同一纪律）：登记绑定的规范源路径
       * 本身即已授权；规划快照从该源仓库派生。 */
      const source = await verifyPlanning(binding, binding.canonicalPath);
      const target = await options.preparationPaths.locateProjectResource({ projectId: binding.projectId },
        { type: 'planning_workspace_directory', featureId });
      const authorizedRoot = roots.find(root => inside(root, target.absolutePath));
      if (!authorizedRoot || source.binding.projectId !== target.projectId) {
        throw new StorageError('ownership', 'WorkWorkspace.locatePlanning', 'Planning workspace path outside authorized roots');
      }
      /* DAG / F-002：只定位不创建。detached 快照 worktree 由规划快照准备器创建
       * 后经 verify(realpath + repoIdentity) 复核；此处令牌仅用于认领绑定
       * planning 专用 workspace 资源键（与编码 worktree 键严格不同）。 */
      return issue(binding, target.absolutePath, authorizedRoot);
    },
    verify(binding, input) {
      return verify(binding, input, inspector);
    },
    inspect(token) {
      if (!token || typeof token !== 'object' || !tokens.has(token)) {
        throw new StorageError('validation', 'WorkWorkspace.inspect', 'Unverified workspace identity');
      }
      return token as VerifiedWorkWorkspace;
    },
  };
}
