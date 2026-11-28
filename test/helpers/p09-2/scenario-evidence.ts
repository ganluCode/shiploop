import { verifyEvidenceArtifacts, type EvidenceArtifact } from '../p09-1/evidence-artifacts.ts';
import { sentinels } from '../p09-1/scenario-config.ts';

/** Completeness assessment only. Business assertions and actual collection remain mandatory. */
export const runScenarioIds = ['push-enabled', 'push-disabled', 'no-change', 'preflight-rejected', 'verification-failed', 'manual-gate'] as const;
export type RunScenarioId = typeof runScenarioIds[number];
export interface ScenarioEvidence {
  commit: string; scenario: RunScenarioId; outcome: 'not_run' | 'passed' | 'fail' | 'timeout'; sourceDirty: boolean;
  cleanup: { processesStopped: boolean; exitObserved: boolean; resourcesRemoved: boolean };
  artifacts: readonly EvidenceArtifact[];
}

/** Integrity does not establish that files contain genuine business facts. */
export function assessRunScenario(evidence: ScenarioEvidence | null, expected: { commit: string; scenario: RunScenarioId }, root: string): 'not_run' | 'fail' | 'inconclusive' | 'complete' {
  if (!evidence || evidence.outcome === 'not_run') return 'not_run';
  if (evidence.outcome === 'fail' || evidence.outcome === 'timeout') return 'fail';
  if (evidence.outcome !== 'passed' || !/^[a-f0-9]{40}$/.test(expected.commit)
    || !runScenarioIds.includes(expected.scenario) || evidence.commit !== expected.commit || evidence.scenario !== expected.scenario
    || evidence.sourceDirty !== false || evidence.cleanup?.processesStopped !== true || evidence.cleanup?.exitObserved !== true
    || evidence.cleanup?.resourcesRemoved !== true || !Array.isArray(evidence.artifacts)) return 'inconclusive';
  const required = ['sqlite', 'git', 'host', 'cli'];
  if (evidence.artifacts.some(item => !item || typeof item.observation !== 'string' || typeof item.path !== 'string' || typeof item.sha256 !== 'string')
    || new Set(evidence.artifacts.map(item => item.path)).size !== evidence.artifacts.length
    || new Set(evidence.artifacts.map(item => item.sha256)).size !== evidence.artifacts.length
    || verifyEvidenceArtifacts(root, required, evidence.artifacts, Object.values(sentinels)).length) return 'inconclusive';
  return 'complete';
}
