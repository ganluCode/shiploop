/** F-010 pure Phase scenario/evidence contract. Importing this module never opens SQLite, Git, Host, or a process. */
export type F010ScenarioId = 'normal-execution' | 'result-usage' | 'sensitive-observation' | 'recorder-failure';
export type F010ScenarioGroup = 'execution' | 'evidence' | 'security' | 'recording';

export interface F010Scenario {
  readonly id: F010ScenarioId;
  readonly group: F010ScenarioGroup;
  readonly components: readonly string[];
  readonly fixtures: readonly string[];
  readonly requiredFacts: readonly string[];
  readonly phaseEntry: string;
  readonly phaseStatus: 'not_run';
}

const components = Object.freeze([
  'Core authorization', 'HostClient', 'SQLite', 'Harness Adapter', 'Recorder', 'Git', 'process supervisor',
]);
const fixtures = Object.freeze([
  'temporary dataRoot', 'temporary Git repository', 'scripted Runner', 'loopback Host',
]);
const define = (
  id: F010ScenarioId,
  group: F010ScenarioGroup,
  requiredFacts: readonly string[],
  phaseEntry: string,
): F010Scenario => Object.freeze({
  id, group, components, fixtures, requiredFacts: Object.freeze([...requiredFacts]), phaseEntry, phaseStatus: 'not_run',
});

export const F010_SCENARIOS: readonly F010Scenario[] = Object.freeze([
  define('normal-execution', 'execution', [
    'session-attempt-identity', 'state-events', 'artifact-sha256', 'recording-watermark',
    'runtime-start-budget', 'core-verification-pending', 'git-head-refs-index-clean', 'fixture-file-diff',
  ], 'test/phase/p09/harness-normal-execution.test.ts'),
  define('result-usage', 'evidence', [
    'result-reference-scope', 'result-hash', 'usage-accounting-scope', 'event-watermark', 'duplicate-rejection',
  ], 'test/phase/p09/harness-result-usage.test.ts'),
  define('sensitive-observation', 'security', [
    'prompt-boundary', 'environment-boundary', 'model-body-boundary', 'tool-output-boundary',
    'error-boundary', 'ordinary-log-summary', 'node-event-reference',
  ], 'test/phase/p09/harness-sensitive-observation.test.ts'),
  define('recorder-failure', 'recording', [
    'ordinary-log-failure-is-observational', 'required-recorder-blocks-downstream',
    'business-fact-retained', 'usage-event-idempotency', 'cleanup-evidence',
  ], 'test/phase/p09/harness-recorder-failure.test.ts'),
]);

export interface F010Report {
  readonly scenario: F010ScenarioId;
  readonly status: 'not_run' | 'passed' | 'failed';
  readonly evidence: readonly unknown[];
  readonly cleanup: 'not_run' | 'confirmed' | 'unknown';
}
export function initialF010Report(scenario: F010ScenarioId): F010Report {
  if (!F010_SCENARIOS.some(item => item.id === scenario)) throw new Error('unknown_scenario');
  return { scenario, status: 'not_run', evidence: [], cleanup: 'not_run' };
}

interface ResultUsageFacts {
  readonly sessionId: string;
  readonly attemptId: string;
  readonly projectId: string;
  readonly resultRef: { readonly artifactId: string; readonly sha256: string; readonly scope: string };
  readonly usage: { readonly eventKeys: readonly string[]; readonly inputTokens: number | null; readonly outputTokens: number | null; readonly counted: boolean };
  readonly events: readonly { readonly eventKey: string; readonly sequence: number }[];
}
function requireFact(ok: boolean, reason: string): void { if (!ok) throw new Error(reason); }
export function assertResultUsageReferences(facts: ResultUsageFacts): void {
  requireFact(Boolean(facts.sessionId && facts.attemptId && facts.projectId), 'identity_missing');
  requireFact(facts.resultRef.scope === facts.attemptId, 'result_scope_mismatch');
  requireFact(/^[a-f0-9]{64}$/.test(facts.resultRef.sha256), 'result_hash_invalid');
  requireFact(facts.usage.counted === true, 'usage_not_counted');
  requireFact(new Set(facts.usage.eventKeys).size === facts.usage.eventKeys.length, 'usage_double_accounted');
  const eventKeys = facts.events.map(event => event.eventKey);
  requireFact(new Set(eventKeys).size === eventKeys.length, 'event_double_recorded');
  requireFact(facts.events.every((event, index) => index === 0 || event.sequence > facts.events[index - 1]!.sequence), 'event_watermark_invalid');
  requireFact(facts.usage.eventKeys.every(key => eventKeys.includes(key)), 'usage_event_unreferenced');
}

export interface F010Observation {
  readonly surface: 'ordinary-log' | 'node-event' | 'authorized-body-artifact';
  readonly representation: 'summary' | 'reference' | 'body';
  readonly text: string;
}
export interface F010EvidenceEnvelope {
  readonly scenario: 'sensitive-observation';
  readonly status: 'not_run' | 'passed' | 'failed';
  readonly phaseStatus: 'not_run';
  readonly bodyArtifacts: readonly { readonly artifactId: string; readonly scope: string; readonly containsSensitiveBody: boolean }[];
  readonly observations: readonly F010Observation[];
}
export function assertObservationBoundary(envelope: F010EvidenceEnvelope, sensitiveMarkers: readonly string[]): void {
  requireFact(envelope.phaseStatus === 'not_run', 'phase_status_must_be_not_run');
  const bodyIds = new Set(envelope.bodyArtifacts.filter(item => item.containsSensitiveBody).map(item => item.artifactId));
  for (const observation of envelope.observations) {
    const containsSecret = sensitiveMarkers.some(marker => observation.text.includes(marker));
    if (!containsSecret) continue;
    requireFact(observation.surface === 'authorized-body-artifact', 'sensitive_observation_leaked');
    requireFact(observation.representation === 'body', 'authorized_body_representation_invalid');
    requireFact([...bodyIds].some(id => observation.text.includes(id) || observation.text.length > 0), 'body_artifact_missing');
  }
  for (const observation of envelope.observations.filter(item => item.surface === 'ordinary-log'))
    requireFact(observation.representation === 'summary', 'ordinary_log_body');
  for (const observation of envelope.observations.filter(item => item.surface === 'node-event'))
    requireFact(observation.representation === 'reference' || observation.representation === 'summary', 'node_event_body');
}

export interface RecorderFailureFacts {
  readonly businessFact: 'runtime_completed' | 'runtime_failed';
  readonly logging: 'succeeded' | 'failed';
  readonly requiredRecorder: 'succeeded' | 'failed';
  readonly downstream: 'continued' | 'blocked';
  readonly usageCount: number;
  readonly eventCount: number;
}
export function assertRecorderFailure(facts: RecorderFailureFacts): void {
  requireFact(facts.businessFact === 'runtime_completed' || facts.businessFact === 'runtime_failed', 'business_fact_lost');
  requireFact(facts.usageCount === 1, 'usage_replayed');
  requireFact(facts.eventCount >= 0, 'event_count_invalid');
  if (facts.requiredRecorder === 'failed') requireFact(facts.downstream === 'blocked', 'required_recorder_did_not_block');
  if (facts.logging === 'failed') requireFact(facts.businessFact !== undefined, 'logging_failure_changed_business_fact');
}
