/** Pure F-009 Phase scenario contract. Real resource execution remains selectable and starts as not_run. */
import { createHash } from 'node:crypto';

export type CodexPhaseGroup = 'normal' | 'security' | 'audit';
export type CodexPhaseScenarioId =
  | 'normal-execution'
  | 'security-boundary'
  | 'diagnostic-audit';

export interface CodexPhaseScenario {
  readonly id: CodexPhaseScenarioId;
  readonly group: CodexPhaseGroup;
  readonly phaseStatus: 'not_run';
  readonly cliMode: 'normal' | 'auth-failure' | 'sandbox-rejected' | 'nonzero' | 'missing-terminal' | 'missing-usage' | 'sensitive';
  readonly components: readonly string[];
  readonly fixtures: readonly string[];
  readonly requiredFacts: readonly string[];
  readonly phaseEntry: string;
}

const components = Object.freeze([
  'Core authorization', 'CommandProcessPort', 'temporary Git/worktree', 'SQLite', 'loopback HostClient', 'Recorder',
]);
const fixtures = Object.freeze([
  'temporary dataRoot', 'temporary Git repository', 'isolated environment', 'fake CLI protocol substitute',
]);
const define = (id: CodexPhaseScenarioId, group: CodexPhaseGroup, cliMode: CodexPhaseScenario['cliMode'], requiredFacts: readonly string[], phaseEntry: string): CodexPhaseScenario =>
  Object.freeze({ id, group, phaseStatus: 'not_run', cliMode, components, fixtures, requiredFacts: Object.freeze([...requiredFacts]), phaseEntry });

export const CODEX_PHASE_SCENARIOS: readonly CodexPhaseScenario[] = Object.freeze([
  define('normal-execution', 'normal', 'normal', [
    'controlled-stdin', 'cwd-evidence', 'allowed-environment', 'tool-and-reply-events', 'approved-marker',
    'session-attempt-identity', 'result-sha256', 'exit-fact', 'duration', 'runtime-start-budget', 'single-settlement',
  ], 'test/modules/p09/f09/t009.test.ts'),
  define('security-boundary', 'security', 'sandbox-rejected', [
    'start-barrier', 'cwd-and-symlink-drift-rejected', 'branch-drift-rejected', 'expired-permission-rejected',
    'unsupported-sandbox-rejected', 'no-unauthorized-side-effect', 'secret-not-visible', 'global-config-unchanged',
  ], 'test/modules/p09/f09/t009.test.ts'),
  define('diagnostic-audit', 'audit', 'sensitive', [
    'auth-failure', 'sandbox-failure', 'nonzero-exit', 'missing-terminal', 'missing-usage', 'chunked-sensitive-output',
    'classification', 'null-or-partial-usage', 'redacted-log', 'truncated-diagnostic', 'required-recording-blocks',
    'git-and-database-facts-unchanged',
  ], 'test/modules/p09/f09/t009.test.ts'),
]);

export interface CodexProtocolSample {
  readonly type: string;
  readonly payload: Record<string, unknown>;
}
export const CODEX_PROTOCOL_SAMPLES: readonly CodexProtocolSample[] = Object.freeze([
  { type: 'thread.started', payload: { thread_id: 'fake-native-session' } },
  { type: 'item.started', payload: { item: { type: 'command_execution', id: 'fake-tool-1' } } },
  { type: 'item.completed', payload: { item: { type: 'agent_message', id: 'fake-message-1', text: 'fake protocol reply' } } },
  { type: 'turn.completed', payload: { usage: { input_tokens: 3, output_tokens: 2 } } },
]);

export function fakeCliSha256(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

export interface CodexEvidenceFacts {
  readonly prompt: string;
  readonly report: { readonly cwd: string; readonly environment: Record<string, string | undefined>; readonly promptSha256: string };
  readonly markerExists: boolean;
  readonly resultSha256: string;
  readonly exitCode: number | null;
  readonly durationMs: number | null;
  readonly runtimeStarts: number;
  readonly settlements: number;
  readonly phaseStatus: 'not_run';
}
export function assertCodexNormalEvidence(facts: CodexEvidenceFacts): void {
  if (facts.phaseStatus !== 'not_run') throw new Error('phase_status_must_be_not_run');
  if (!facts.markerExists) throw new Error('approved_marker_missing');
  if (facts.report.promptSha256 !== createHash('sha256').update(facts.prompt).digest('hex')) throw new Error('prompt_hash_mismatch');
  if (!/^[a-f0-9]{64}$/.test(facts.resultSha256)) throw new Error('result_hash_invalid');
  if (facts.exitCode !== 0 || facts.durationMs === null || facts.durationMs < 0) throw new Error('exit_fact_invalid');
  if (facts.runtimeStarts !== 1 || facts.settlements !== 1) throw new Error('single_settlement_invalid');
}

export function assertCodexEnvironment(report: CodexEvidenceFacts['report'], secret: string): void {
  if (Object.keys(report.environment).some(key => !['PATH', 'CODEX_FAKE_MODE'].includes(key))) throw new Error('undeclared_environment_visible');
  if (Object.values(report.environment).some(value => value?.includes(secret))) throw new Error('secret_visible');
}

export interface CodexAuditObservation { readonly surface: 'ordinary-log' | 'record-artifact'; readonly representation: 'summary' | 'reference' | 'body'; readonly text: string }
export function assertCodexAuditBoundary(observations: readonly CodexAuditObservation[], sensitive: readonly string[]): void {
  for (const observation of observations) {
    if (observation.surface === 'ordinary-log' && observation.representation !== 'summary') throw new Error('ordinary_log_body');
    if (sensitive.some(marker => observation.text.includes(marker)) && observation.surface !== 'record-artifact') throw new Error('sensitive_observation_leaked');
  }
}
