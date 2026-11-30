import type {
  RuntimeErrorKind,
  RuntimeExecutionResult,
  RuntimeUsageReport,
  UsageObservationKind,
} from 'shiploop-core';
import { aggregateUsage, normalizeUsageObservations } from 'shiploop-core';
import type { UsageObservationInput } from 'shiploop-core';

/** Facts supplied by the supervised process boundary. stderr is deliberately
 * accepted only as an input fact and is never retained or returned. */
export interface ClaudeProcessFacts {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number | null;
  readonly timedOut: boolean;
  readonly cancelRequested: boolean;
  readonly errorCode?: string | null;
  readonly stderr?: string | null;
}

export interface ClaudeNativeTerminal {
  readonly sessionId: string;
  readonly terminal: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  readonly reason: string | null;
  readonly text: string | null;
  readonly usage: RuntimeUsageReport | null;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly durationMs?: number | null;
}

export interface ClaudeUsageObservation {
  readonly key: string;
  readonly kind: UsageObservationKind;
  readonly usage: RuntimeUsageReport;
  readonly requestId?: string | null;
  readonly eventId?: string | null;
}

export interface ClaudeFinalUsage {
  readonly key: string;
  readonly usage: RuntimeUsageReport;
}

export interface ClaudeUsageNormalizationInput {
  readonly sessionId: string;
  readonly observations: readonly ClaudeUsageObservation[];
  readonly final?: ClaudeFinalUsage | null;
}

export interface ClaudeUsageNormalization {
  readonly usage: RuntimeUsageReport | null;
  readonly observationKeys: readonly string[];
  readonly diagnostics: readonly string[];
}

export interface ClaudePublishedResultReference { readonly reference: string }
export type ClaudeResultPublisher = (text: string) => Promise<ClaudePublishedResultReference> | ClaudePublishedResultReference;

export interface ClaudeResultNormalizationInput {
  readonly sessionId: string;
  readonly native: ClaudeNativeTerminal | null;
  readonly process: ClaudeProcessFacts;
  readonly lastEventSequence?: number | null;
  readonly observedUsage?: RuntimeUsageReport | null;
  readonly publishResult?: ClaudeResultPublisher;
}

export interface ClaudeResultError {
  readonly kind: RuntimeErrorKind;
  readonly reason: string;
}

export interface ClaudeNormalizedResult {
  readonly sessionId: string;
  readonly result: RuntimeExecutionResult;
  readonly error: ClaudeResultError | null;
  readonly publishedResultRef: string | null;
  readonly usage: ClaudeUsageNormalization;
}

const ERROR_MAP: Readonly<Record<string, ClaudeResultError>> = {
  authentication_failed: { kind: 'authentication', reason: 'claude_authentication_failed' },
  authentication_required: { kind: 'authentication', reason: 'claude_authentication_required' },
  auth_failed: { kind: 'authentication', reason: 'claude_authentication_failed' },
  cli_missing: { kind: 'missing_runtime', reason: 'claude_cli_missing' },
  missing_runtime: { kind: 'missing_runtime', reason: 'claude_cli_missing' },
  permission_denied: { kind: 'permission', reason: 'claude_permission_denied' },
  permission_required: { kind: 'permission', reason: 'claude_permission_denied' },
  version_incompatible: { kind: 'configuration', reason: 'claude_cli_version_incompatible' },
  configuration_invalid: { kind: 'configuration', reason: 'claude_configuration_invalid' },
  protocol_invalid: { kind: 'protocol', reason: 'claude_protocol_invalid' },
  process_failed: { kind: 'process', reason: 'claude_process_failed' },
  timeout: { kind: 'timeout', reason: 'claude_timeout' },
};

function processError(facts: ClaudeProcessFacts): ClaudeResultError | null {
  if (facts.timedOut) return ERROR_MAP.timeout;
  if (facts.cancelRequested) return null;
  const code = facts.errorCode?.toLowerCase() ?? '';
  const mapped = ERROR_MAP[code];
  if (mapped !== undefined) return mapped;
  if (facts.signal !== null) return { kind: 'process', reason: 'claude_abnormal_signal' };
  if (facts.exitCode !== null && facts.exitCode !== 0) return { kind: 'process', reason: 'claude_process_unknown_exit' };
  return null;
}

function usageIdentity(sessionId: string, observation: ClaudeUsageObservation | ClaudeFinalUsage): UsageObservationInput['identity'] {
  return {
    runtime: 'claude-cli', provider: 'anthropic', model: null,
    attemptId: `claude-attempt-${sessionId}`, sessionId, invocationId: `claude-invocation-${sessionId}`,
    requestId: 'requestId' in observation ? observation.requestId ?? null : null,
    messageId: null, eventId: 'eventId' in observation ? observation.eventId ?? observation.key : observation.key,
    providerSessionId: sessionId, providerRequestId: null, recovery: 'new',
  };
}

/** Uses the Core usage normalizer once for the complete observation set. A final
 * report supersedes event/request snapshots, so cumulative provider totals are
 * never added to their own child observations. */
export function normalizeClaudeUsage(input: ClaudeUsageNormalizationInput): ClaudeUsageNormalization {
  const diagnostics: string[] = [];
  const source = input.final === null || input.final === undefined
    ? input.observations.map(row => ({ identity: usageIdentity(input.sessionId, row), usage: row.usage, kind: row.kind, observationKey: row.key }))
    : [{ identity: usageIdentity(input.sessionId, input.final), usage: input.final.usage, kind: 'attempt' as const, observationKey: input.final.key, final: true }];
  if (input.final !== null && input.final !== undefined && input.observations.length > 0) {
    diagnostics.push('final_snapshot_supersedes_child_observations');
  }
  if (source.length === 0) return { usage: null, observationKeys: [], diagnostics: ['usage_missing'] };
  const normalized = normalizeUsageObservations(source);
  const aggregate = aggregateUsage(normalized);
  const first = normalized.find(row => row.counted) ?? normalized[0];
  if (aggregate.coverage === 'unknown') diagnostics.push('usage_coverage_unknown');
  if (aggregate.coverage === 'partial') diagnostics.push('usage_coverage_partial');
  return {
    usage: first === undefined ? null : {
      ...first.normalizedUsage,
      inputTokens: aggregate.totals.inputTokens,
      outputTokens: aggregate.totals.outputTokens,
      cacheReadTokens: aggregate.totals.cacheReadTokens,
      cacheWriteTokens: aggregate.totals.cacheWriteTokens,
      reasoningTokens: aggregate.totals.reasoningTokens,
      providerTotalTokens: aggregate.totals.providerTotalTokens,
      costUsdMicros: aggregate.totals.costUsdMicros,
      coverage: aggregate.coverage,
      accounting: aggregate.accounting,
      normalization: aggregate.normalization,
      sourceRefs: aggregate.sourceRefs.map(sourceRef => sourceRef.ref),
      completeness: aggregate.coverage === 'reported' ? 'complete' : aggregate.coverage,
    },
    observationKeys: aggregate.observationKeys,
    diagnostics: [...new Set([...diagnostics, ...aggregate.diagnostics])],
  };
}

function resultReason(error: ClaudeResultError | null, native: ClaudeNativeTerminal | null): string | null {
  if (error !== null) return error.reason;
  if (native?.terminal === 'cancelled') return 'claude_cancelled';
  if (native?.terminal === 'timed_out') return 'claude_timeout';
  if (native?.terminal === 'failed') return 'claude_native_failure';
  return null;
}

/** Merges native terminal evidence with supervised process facts. Only a
 * successful, observed native terminal and a clean process can complete. */
export async function normalizeClaudeResult(input: ClaudeResultNormalizationInput): Promise<ClaudeNormalizedResult> {
  const nativeUsage = input.native?.usage ?? input.observedUsage ?? null;
  const usage = nativeUsage === null ? { usage: null, observationKeys: [], diagnostics: ['usage_missing'] } : normalizeClaudeUsage({
    sessionId: input.native?.sessionId ?? input.sessionId,
    observations: [],
    final: { key: 'final-result', usage: nativeUsage },
  });
  const processFailure = processError(input.process);
  const cancelled = input.process.cancelRequested || input.native?.terminal === 'cancelled';
  const timedOut = input.process.timedOut || input.native?.terminal === 'timed_out' || processFailure?.kind === 'timeout';
  const cleanProcess = input.process.exitCode === null || input.process.exitCode === 0;
  const successful = input.native?.terminal === 'completed' && cleanProcess && input.process.signal === null
    && !cancelled && !timedOut && processFailure === null;
  const error = successful ? null : processFailure
    ?? (cancelled ? { kind: 'process' as const, reason: 'claude_cancelled' } : null)
    ?? (timedOut ? ERROR_MAP.timeout : null)
    ?? (input.native === null ? { kind: 'process' as const, reason: 'claude_missing_terminal' } : null)
    ?? (input.native?.terminal === 'failed' ? { kind: 'process' as const, reason: 'claude_native_failure' } : null)
    ?? (input.native?.terminal === 'cancelled' ? { kind: 'process' as const, reason: 'claude_cancelled' } : null)
    ?? { kind: 'process' as const, reason: 'claude_process_unknown' };
  const terminal = successful ? 'completed' : cancelled ? 'cancelled' : timedOut ? 'timed_out' : 'failed';
  const result: RuntimeExecutionResult = {
    schemaVersion: 1, terminal, reason: resultReason(error, input.native),
    exitCode: input.process.exitCode, signal: input.process.signal,
    durationMs: input.process.durationMs ?? input.native?.durationMs ?? null,
    usage: usage.usage, lastEventSequence: input.lastEventSequence ?? null,
    providerSessionId: input.native?.sessionId ?? null,
  };
  let publishedResultRef: string | null = null;
  if (successful && input.publishResult !== undefined && input.native?.text !== null && input.native?.text !== undefined) {
    publishedResultRef = (await input.publishResult(input.native.text)).reference;
  }
  return { sessionId: input.sessionId, result, error, publishedResultRef, usage };
}
