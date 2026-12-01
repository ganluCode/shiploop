import { expect, it } from 'vitest';
import { observeGitCommit } from '../../../../packages/core/src/application/git-commit-observation.ts';
import { gitOperationCommitMessage } from '../../../../packages/core/src/ports/controlled-git-commit.ts';
import type { GitOperationIntent } from '../../../../packages/core/src/ports/git-operations.ts';
import type { GitCommitFacts } from '../../../../packages/core/src/ports/controlled-git-commit.ts';

it('reconciles a lost commit receipt only when Git facts match the recorded operation', () => {
  const identity = { name: 'Developer', email: 'dev@example.test', confirmed: true };
  const intent = { operationId: 'operation-1', operationType: 'task_commit', expectedHead: 'old',
    candidateTree: 'tree', gitIdentity: identity, message: 'Verified task' } as GitOperationIntent;
  const facts = { head: 'new', tree: 'tree', parents: ['old'],
    message: gitOperationCommitMessage(intent.message, intent.operationId),
    author: identity, committer: identity } as GitCommitFacts;
  expect(observeGitCommit(intent, facts)).toMatchObject({ outcome: 'matched', actualCommit: 'new', actualTree: 'tree' });
  expect(observeGitCommit(intent, null)).toMatchObject({ outcome: 'unknown', reasonCode: 'git_facts_unavailable' });
  expect(observeGitCommit(intent, { ...facts, parents: ['other'] })).toMatchObject({ outcome: 'unknown', reasonCode: 'unexplained_head_drift' });
  expect(observeGitCommit(intent, { ...facts, tree: 'changed' })).toMatchObject({ outcome: 'unknown', reasonCode: 'candidate_tree_mismatch' });
  expect(observeGitCommit(intent, { ...facts, head: 'old' })).toMatchObject({ outcome: 'not_executed' });
});
