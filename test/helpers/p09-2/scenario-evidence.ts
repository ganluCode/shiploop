import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyEvidenceArtifacts, type EvidenceArtifact } from '../p09-1/evidence-artifacts.ts';
import { sentinels } from '../p09-1/scenario-config.ts';
import { assertScenarioFacts, type ScenarioFacts } from './run-scenario-assertions.ts';

/** Completeness assessment only. Business assertions and actual collection remain mandatory. */
export const runScenarioIds = ['push-enabled', 'push-disabled', 'no-change', 'preflight-rejected', 'verification-failed', 'manual-gate'] as const;
export type RunScenarioId = typeof runScenarioIds[number];
export interface ScenarioEvidence {
  commit: string; scenario: RunScenarioId; debug: boolean; outcome: 'not_run' | 'passed' | 'fail' | 'timeout'; sourceDirty: boolean;
  cleanup: { processesStopped: boolean; exitObserved: boolean; resourcesRemoved: boolean };
  artifacts: readonly EvidenceArtifact[];
}

/** Integrity does not establish that files contain genuine business facts. */
export function assessRunScenario(evidence: ScenarioEvidence | null, expected: { commit: string; scenario: RunScenarioId; debug: boolean }, root: string): 'not_run' | 'fail' | 'inconclusive' | 'complete' {
  if (!evidence || evidence.outcome === 'not_run') return 'not_run';
  if (evidence.outcome === 'fail' || evidence.outcome === 'timeout') return 'fail';
  if (evidence.outcome !== 'passed' || !/^[a-f0-9]{40}$/.test(expected.commit)
    || !runScenarioIds.includes(expected.scenario) || evidence.commit !== expected.commit || evidence.scenario !== expected.scenario
    || evidence.sourceDirty !== false || evidence.debug !== expected.debug || typeof expected.debug !== 'boolean'
    || evidence.cleanup?.processesStopped !== true || evidence.cleanup?.exitObserved !== true
    || evidence.cleanup?.resourcesRemoved !== true || !Array.isArray(evidence.artifacts)) return 'inconclusive';
  const required = ['sqlite', 'git', 'host', 'cli'];
  if (evidence.artifacts.some(item => !item || typeof item.observation !== 'string' || typeof item.path !== 'string' || typeof item.sha256 !== 'string')
    || new Set(evidence.artifacts.map(item => item.path)).size !== evidence.artifacts.length
    || new Set(evidence.artifacts.map(item => item.sha256)).size !== evidence.artifacts.length
    || verifyEvidenceArtifacts(root, required, evidence.artifacts, Object.values(sentinels)).length) return 'inconclusive';
  try {
    let runId: string | null | undefined;
    for (const item of evidence.artifacts) {
      const body = JSON.parse(readFileSync(join(root, item.path), 'utf8'));
      if (body.schemaVersion !== 1 || body.commit !== expected.commit || body.scenario !== expected.scenario
        || body.debug !== expected.debug || body.observation !== item.observation || body.value === undefined) return 'inconclusive';
      if (expected.scenario === 'preflight-rejected' ? body.runId !== null : typeof body.runId !== 'string' || !body.runId) return 'inconclusive';
      if (runId !== undefined && runId !== body.runId) return 'inconclusive';
      runId = body.runId;
    }
  } catch { return 'inconclusive'; }
  return 'complete';
}

/** Offline replay binds the four captures and rechecks the actual business evidence, not labels. */
export function assessStoredRunScenario(evidence: ScenarioEvidence | null, expected: { commit: string; scenario: RunScenarioId; debug: boolean }, root: string) {
  const integrity = assessRunScenario(evidence, expected, root);
  if (integrity !== 'complete' || !evidence) return integrity;
  try {
    const value = (kind: string) => {
      const artifact = evidence.artifacts.find(item => item.observation === kind);
      if (!artifact) throw new Error('missing_evidence');
      return JSON.parse(readFileSync(join(root, artifact.path), 'utf8'));
    };
    const hostEnvelope = value('host'), host = hostEnvelope.value;
    const facts = host.facts as ScenarioFacts;
    if (facts.runId !== hostEnvelope.runId) return 'inconclusive';
    assertScenarioFacts(facts, expected.commit, expected.scenario);
    if (JSON.stringify(value('git').value) !== JSON.stringify(facts.git)
      || JSON.stringify(value('sqlite').value) !== JSON.stringify({ snapshot: facts.snapshot, durable: facts.durable })
      || JSON.stringify(host.query.nodes) !== JSON.stringify(facts.nodes)
      || JSON.stringify(value('cli').value.nodes) !== JSON.stringify(facts.nodes)) return 'inconclusive';
    return 'complete';
  } catch { return 'inconclusive'; }
}
