import { isDeepStrictEqual } from 'node:util';
import type { IntegrationExecutionObservation } from '../ports/git-integration-journal.js';
import type { GitOperationRecord } from '../ports/git-operations.js';
import type { GitCommitFacts } from '../ports/controlled-git-commit.js';
import { StorageError } from '../ports/errors.js';

/** A repair commit proves one frozen merge step, never full dependency coverage. */
export function repairedIntegrationStep(source: GitOperationRecord, before: IntegrationExecutionObservation,
  commit: GitOperationRecord, facts: GitCommitFacts): IntegrationExecutionObservation {
  const plan = source.intent.integrationPlan, workspace = before.workspace;
  const featureId = plan?.mergeOrder[before.steps.length];
  const inputSha = plan?.predecessors.find(p => p.featureId === featureId)?.delivery?.commitSha;
  const binding = commit.intent.budgetSnapshot?.gitAgentRepair as {sourceOperationId?:string;sourceInputDigest?:string;parents?:readonly string[]}|undefined;
  if (!plan || !workspace || !featureId || !inputSha || before.reason !== 'merge_conflict'
    || commit.status !== 'succeeded' || commit.intent.operationType !== 'integration_commit'
    || commit.intent.projectId !== source.intent.projectId || commit.intent.runId !== source.intent.runId
    || commit.intent.worktreePath !== source.intent.worktreePath || binding?.sourceOperationId !== source.intent.operationId
    || binding.sourceInputDigest !== plan.inputDigest || facts.head !== commit.actualCommit || facts.tree !== commit.actualTree
    || !isDeepStrictEqual(facts.parents,[workspace.currentHead,inputSha]) || !isDeepStrictEqual(binding.parents,facts.parents)) {
    throw new StorageError('conflict','IntegrationRepair.step','Repaired merge does not match the next frozen input',
      {details:{reason:'repair_merge_step_mismatch'}});
  }
  const steps = [...before.steps,{ordinal:before.steps.length+1,featureId,inputSha,parentBefore:workspace.currentHead,
    parents:facts.parents,commitSha:facts.head,treeSha:facts.tree,status:'succeeded' as const}];
  return {outcome:'merging',reason:null,steps,workspace:{...workspace,status:'ready',currentHead:facts.head,steps,
    facts:{head:facts.head,tree:facts.tree,parents:facts.parents,statusPorcelain:'',unresolvedPaths:[]}}};
}
