import { createArtifactVerifier } from '../../application/artifact-verify.js';
import { gitCommitSourceDigest } from '../../application/controlled-git-commit.js';
import { verificationCodeIdentity } from '../../ports/verification-aggregate.js';
import type { ArtifactFileStore } from '../../ports/artifact-files.js';
import type { WorkspaceInspection } from '../../ports/workspace-inspector.js';
import type { SqliteStorageSession } from './session.js';
import { createSqliteArtifactStore } from './artifact-store.js';

/** A failed pre-intent commit may already have staged new files. Reuse only an
 * immutable same-Attempt inspection that proves the passed code and today's bytes.
 * This reader grants no approval, ownership or permission to release occupancy.
 */
export async function readPreIntentTaskCommitInspection(session: SqliteStorageSession,
  files: ArtifactFileStore, input: { projectId: string; attemptId: string; codeDigest: string;
    current: WorkspaceInspection }): Promise<WorkspaceInspection | null> {
  const prefix = `attempts/${input.attemptId}/commits/`;
  const rows = session.database.prepare(`SELECT id FROM artifacts WHERE project_id=?
    AND kind='task_commit_inspection' AND status='ready' AND media_type='application/json'
    AND substr(storage_locator,1,?)=? ORDER BY created_at DESC,rowid DESC LIMIT 17`)
    .all(input.projectId, prefix.length, prefix) as { id: string }[];
  if (rows.length > 16) return null;
  const verifier = createArtifactVerifier({ artifacts: createSqliteArtifactStore(session), files,
    limits: { maxReadBytes: 4 * 1024 * 1024 } });
  for (const row of rows) {
    try {
      const saved = await verifier.readVerifiedContent(input.projectId, row.id);
      const inspection = JSON.parse(Buffer.from(saved.content).toString('utf8')) as WorkspaceInspection;
      const repository = inspection.repository, current = input.current.repository;
      if (inspection.complete !== true || inspection.schemaVersion !== 1
        || repository.repositoryBindingId !== current.repositoryBindingId
        || repository.repositoryBindingRevision !== current.repositoryBindingRevision
        || repository.repoIdentity !== current.repoIdentity || repository.canonicalPath !== current.canonicalPath
        || repository.gitCommonDir !== current.gitCommonDir || repository.branch !== current.branch
        || repository.baseCommit !== current.baseCommit || repository.headCommit !== current.headCommit
        || verificationCodeIdentity(inspection).codeDigest !== input.codeDigest
        || gitCommitSourceDigest(inspection) !== gitCommitSourceDigest(input.current)) continue;
      return inspection;
    } catch { /* Missing, corrupt or unrelated evidence cannot authorize reuse. */ }
  }
  return null;
}
