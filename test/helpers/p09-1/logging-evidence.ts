import { verifyEvidenceArtifacts, type EvidenceArtifact } from './evidence-artifacts.ts';

/** Scenario declarations and evidence completeness checks; this does not run Phase scenarios. */
export const loggingScenarios = [
  { id: 'normal-query', observations: ['host', 'cli', 'sqlite', 'git', 'work', 'json', 'batch', 'debug', 'query', 'usage', 'toggle'] },
  { id: 'fault-isolation', observations: ['host', 'sqlite', 'git', 'baseline', 'write', 'serialization', 'redaction', 'rotation', 'close', 'recorder-required', 'sensitive-output', 'occupancy'] },
  { id: 'context-overlap', observations: ['run-identities', 'ready', 'release', 'overlap', 'context-isolation'] },
  { id: 'restart-persistence', observations: ['host-process', 'cli-process', 'exit', 'restart', 'toggle', 'old-and-new', 'rotation', 'partial-tail', 'pagination', 'run-filter', 'task-filter', 'managed-files', 'sqlite', 'git'] },
] as const;

export type LoggingScenarioId = typeof loggingScenarios[number]['id'];
export type LoggingEvidenceResult = 'complete' | 'fail' | 'not_run' | 'inconclusive';
export interface LoggingEvidence {
  readonly identity: { readonly commit: string; readonly node: string };
  readonly scenario: string;
  readonly outcome: string;
  readonly observations: readonly string[];
  readonly cleanup: { readonly processesStopped: boolean; readonly resourcesRemoved: boolean; readonly exitObserved: boolean };
}

/** Completeness only: callers must independently collect and validate the actual evidence. */
export function assessLoggingScenario(evidence: LoggingEvidence | null, expected: LoggingEvidence['identity'], scenario: LoggingScenarioId): LoggingEvidenceResult {
  if (evidence === null || evidence.outcome === 'not_run') return 'not_run';
  if (evidence.outcome === 'timeout' || evidence.outcome === 'fail') return 'fail';
  const definition = loggingScenarios.find(item => item.id === scenario);
  if (!definition || evidence.outcome !== 'passed' || !/^[0-9a-f]{40}$/.test(expected.commit)
    || !/^v\d+\.\d+\.\d+$/.test(expected.node) || evidence.identity?.commit !== expected.commit
    || evidence.identity?.node !== expected.node || evidence.scenario !== scenario
    || !Array.isArray(evidence.observations) || !definition.observations.every(item => evidence.observations.includes(item))
    || evidence.cleanup?.processesStopped !== true || evidence.cleanup?.resourcesRemoved !== true || evidence.cleanup?.exitObserved !== true) return 'inconclusive';
  return 'complete';
}

/** Completeness includes artifact integrity; actual business effects still require scenario assertions. */
export function assessStoredLoggingScenario(evidence: LoggingEvidence | null, expected: LoggingEvidence['identity'],
  scenario: LoggingScenarioId, root: string, artifacts: readonly EvidenceArtifact[], sentinels: readonly string[]): LoggingEvidenceResult {
  const assessment = assessLoggingScenario(evidence, expected, scenario);
  if (assessment !== 'complete') return assessment;
  const definition = loggingScenarios.find(item => item.id === scenario)!;
  return verifyEvidenceArtifacts(root, definition.observations, artifacts, sentinels).length ? 'inconclusive' : 'complete';
}
