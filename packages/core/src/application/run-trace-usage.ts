import type { UsageAggregate } from './usage-normalization.js';
import type { FeatureExecutionReport } from './feature-execution-report.js';
import type { RunTraceAttributes } from '../ports/run-trace.js';
import type { TraceObservationIds } from '../ports/trace-observation.js';

export type TraceUsageScope = 'session' | 'attempt' | 'task' | 'run';
export type TraceUsageReader = (ids: TraceObservationIds, scope: TraceUsageScope) => Promise<RunTraceAttributes | undefined>;
const dimensions = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'providerTotalTokens'] as const;
const safeLabel = (v: string | null) => v !== null && v !== 'unknown' && /^[A-Za-z0-9._:-]{1,200}$/.test(v);

/** Mapping only: totals have already passed the shared deduplication/accounting rules.
 * Parent and child scopes overlap; these attributes are not additive counters.
 */
export function projectTraceUsage(scope: TraceUsageScope, aggregate: UsageAggregate,
  counts: { businessAttemptCount?: number; requestRetryCount?: number } = {}): RunTraceAttributes {
  const out: Record<string, string | number | boolean> = { 'usage.scope': scope, 'usage.overlapping': true,
    'usage.basis': aggregate.basis, 'usage.coverage': aggregate.coverage,
    'usage.accounting': aggregate.accounting, 'usage.normalization': aggregate.normalization };
  const gaps = new Set<string>();
  for (const dimension of dimensions) {
    const value = aggregate.totals[dimension];
    if (value === null || value === undefined) gaps.add('missing_tokens');
    else if (!Number.isSafeInteger(value) || value < 0) gaps.add('unsafe_tokens');
    else out[`usage.${dimension}`] = value;
  }
  const identities = aggregate.identities;
  const models = new Set(identities.map(i => JSON.stringify([i.provider, i.model])));
  out['usage.attribution'] = models.size > 1 ? 'multiple' : models.size === 1 ? 'single' : 'unknown';
  if (models.size === 1 && identities[0] && safeLabel(identities[0].provider) && safeLabel(identities[0].model)) {
    out['usage.provider'] = identities[0].provider;
    out['usage.model'] = identities[0].model!;
  } else gaps.add('model_attribution_partial');
  for (const name of ['businessAttemptCount', 'requestRetryCount'] as const) {
    const value = counts[name];
    if (value !== undefined && Number.isSafeInteger(value) && value >= 0) out[`usage.${name}`] = value;
    else gaps.add(name === 'requestRetryCount' ? 'request_retry_unknown' : 'business_attempts_unknown');
  }
  if (aggregate.coverage !== 'reported' || aggregate.accounting === 'unknown' || aggregate.basis === 'none') gaps.add('usage_partial');
  out['usage.completeness'] = gaps.size ? 'partial' : 'complete';
  if (gaps.size) out['usage.gaps'] = [...gaps].sort().join(',');
  return Object.freeze(out);
}

/** Reuse the authorized, immutable-evidence-verified report. Never reattribute
 * historical usage using today's runtime settings, nor reread Recorder streams.
 */
export function readReportTraceUsage(report: FeatureExecutionReport, ids: TraceObservationIds, scope: TraceUsageScope): RunTraceAttributes | undefined {
  if (!ids.projectId || !ids.featureId || !ids.runId || report.feature.featureId !== ids.featureId) return undefined;
  const allAttempts = [...report.tasks.flatMap(t => t.attempts), ...report.planningAttempts];
  // Task projections cover the whole feature, not a particular Run. Do not
  // attach that overlapping total to a Run when it includes other Runs.
  if (scope === 'task' && allAttempts.some(a => a.taskId === ids.taskId &&
    (a.projectId !== ids.projectId || a.featureId !== ids.featureId || a.runId !== ids.runId))) return undefined;
  const attempts = allAttempts.filter(a =>
    a.projectId === ids.projectId && a.featureId === ids.featureId && a.runId === ids.runId &&
    (!ids.taskId || a.taskId === ids.taskId) && (!ids.attemptId || a.id === ids.attemptId));
  if (!attempts.length) return undefined;
  if (scope === 'session' && !report.sessions.some(s => s.id === ids.sessionId && attempts.some(a => a.id === s.attemptId))) return undefined;
  const nodes = scope === 'session' ? report.usage.sessions : scope === 'attempt' ? report.usage.attempts : scope === 'task' ? report.usage.tasks : report.usage.runs;
  const key = scope === 'session' ? ids.sessionId : scope === 'attempt' ? ids.attemptId : scope === 'task' ? ids.taskId : ids.runId;
  const aggregate = nodes.find(n => n.id === key)?.aggregate;
  return aggregate ? projectTraceUsage(scope, aggregate, { businessAttemptCount: attempts.length }) : undefined;
}
