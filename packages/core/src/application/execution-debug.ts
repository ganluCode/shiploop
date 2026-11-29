import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { types } from 'node:util';

const nativeStackGetter = Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get;
import type { DebugScope, DebugSink } from '../ports/execution-debug.js';

const contexts = new AsyncLocalStorage<{ sink: DebugSink; scope: DebugScope; spanId?: string }>();
const identities = ['projectId', 'phaseId', 'batchId', 'runId', 'featureId', 'taskId', 'attemptId', 'sessionId', 'operationId', 'commandId', 'featureCode', 'taskCode',
  'provider', 'model', 'stage', 'status', 'errorCode', 'invocationId', 'requestId', 'eventId'] as const;
/** Legacy diagnostic allowlist, also enforced by the unified output projection. */
export const DEBUG_FACT_KEYS = new Set<string>([...identities, 'status', 'reason', 'code', 'kind', 'name', 'operation', 'stage', 'phase',
  'allowed', 'confirmed', 'stopConfirmed', 'exitCode', 'signal', 'durationMs', 'executionVersion', 'owner', 'ownerId',
  'hostInstanceId', 'revision', 'expectedRevision', 'actualRevision', 'expected', 'actual', 'limit', 'dimension',
  'replayed', 'disposition', 'purpose', 'scope', 'targetKind', 'targetId', 'workKey', 'digest', 'planDigest', 'codeDigest',
  'policyDigest', 'inputDigest', 'sourceDigest', 'contentHash', 'baseCommit', 'headCommit', 'expectedHead', 'actualCommit',
  'targetBaseline', 'commit', 'branch', 'remote', 'remoteDigest', 'before', 'after', 'causeReason', 'gaps', 'blockers',
  'state', 'resourceKey', 'resourceKind', 'leaseUntilUtcMs', 'leaseUntil', 'leaseUntilAt', 'deadlineUtcMs', 'deadlineAtUtcMs',
  'budget', 'budgetSnapshot', 'counters', 'batch', 'run', 'task', 'attempt', 'workspace', 'leases', 'checks', 'results',
  'checkKey', 'required', 'testCount', 'failed', 'passed', 'readyTaskIds', 'nextTaskIds', 'claimed', 'handoff',
  'maxRuns', 'runsCreated', 'maxTotalAttempts', 'attemptsCreated', 'maxRuntimeStarts', 'runtimeStarts', 'maxNoProgressRuns',
  'noProgressRuns', 'maxAttemptsPerRun', 'runTimeLimitMs', 'provider', 'model', 'thinkingLevel', 'complexity', 'strategySource',
  'error', 'cause', 'causeChain', 'result', 'readiness', 'evidenceRef', 'diagnosticRef', 'resultRef', 'terminal',
  'outcome', 'waitingFor', 'selection', 'mode', 'ordinal', 'repairOrdinal', 'maxRepairs', 'checkRefs', 'featureIds',
  'held', 'quarantined', 'released', 'reasonCode', 'executionStage', 'channelId', 'deliveryId', 'eventId', 'eventType',
  'attemptNumber', 'attemptCount', 'skipped', 'nextAttemptAt', 'transport', 'invocationId', 'pid', 'processGroupId',
  'launchId', 'timeoutMs', 'forced', 'stop', 'reasonCodes', 'issues', 'strategy', 'resultCategory', 'pending', 'remaining',
  'queueDepth', 'repeatCount', 'waitMs', 'enabled', 'gate', 'source', 'pathDigest', 'executable', 'gitOperation',
  'projectStatus', 'activeAttempts', 'attemptsWithLeases', 'dispatchOccupied', 'planning', 'target', 'runs', 'reasons', 'eligibility',
  'unconfirmedDimensions', 'ownerVersion', 'stateDigest', 'resourceSet', 'predecessors', 'baseline', 'integrationId',
  'constraint', 'columns', 'maxAttempts', 'attemptsUsed', 'timeoutAtUtcMs', 'startedAtUtcMs', 'createdAtUtcMs',
  'eventsScanned', 'deliveriesCreated', 'lastScannedSequence', 'moreAvailable', 'batchesExecuted', 'lastBatchCreatedDeliveryIds',
  'firstCauseReason', 'retryAttempts', 'retryLimit', 'retryStoppedBy', 'remainingBudgetMs', 'blockedSequence', 'consecutiveFailures',
]);
const token = (value: unknown): value is string => typeof value === 'string'
  && value.length <= 256 && /^[A-Za-z0-9_][A-Za-z0-9_.:@/+-]*$/.test(value)
  && !value.includes('://') && !value.includes('@') && !value.includes('..')
  && !/(?:^|[/:])(?:sk-|ghp_|github_pat_|Bearer|AKIA)/i.test(value);

/** Read data descriptors only; hostile diagnostic input cannot affect the caller. */
function dataProperties(input: object): Record<string, unknown> {
  try {
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(input).slice(0, 96)) {
      if (typeof key !== 'string') continue;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (descriptor && 'value' in descriptor) Object.defineProperty(result, key, { value: descriptor.value, enumerable: true });
    }
    return result;
  } catch { return {}; }
}

/** Field allowlist; does not traverse arbitrary messages, environment, SQL or payload bodies. */
export function debugFacts(input: unknown, depth = 0, budget = { nodes: 0 }): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!input || typeof input !== 'object' || depth > 5 || ++budget.nodes > 512) return result;
  try {
    for (const [key, value] of Object.entries(dataProperties(input))) {
      if (!DEBUG_FACT_KEYS.has(key)) continue;
      if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) || token(value)) result[key] = value;
      else if (Array.isArray(value)) {
        const items = dataProperties(value), values: unknown[] = [];
        for (let i = 0; i < Math.min(32, typeof items.length === 'number' ? items.length : 0); i++) {
          const item = items[String(i)];
          if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item) || token(item)) values.push(item);
          else { const nested = debugFacts(item, depth + 1, budget); if (Object.keys(nested).length) values.push(nested); }
        }
        result[key] = values;
      } else if (typeof value === 'object') { const nested = debugFacts(value, depth + 1, budget); if (Object.keys(nested).length) result[key] = nested; }
    }
  } catch { /* Revoked proxies and other malformed values are auxiliary input. */ }
  return result;
}

function errorName(input: object): unknown {
  try {
    for (let current: object | null = input, depth = 0; current && depth < 5; current = Object.getPrototypeOf(current), depth++) {
      const descriptor = Object.getOwnPropertyDescriptor(current, 'name');
      if (descriptor) return 'value' in descriptor ? descriptor.value : undefined;
    }
  } catch { /* A hostile prototype is not diagnostic authority. */ }
  return undefined;
}

export function debugError(error: unknown, depth = 0, seen = new Set<unknown>()): Record<string, unknown> {
  if (!error || typeof error !== 'object' || depth >= 4 || seen.has(error)) return {};
  seen.add(error);
  const e = dataProperties(error);
  const safe = debugFacts({ name: errorName(error), code: e.code, reason: e.reason, operation: e.operation, kind: e.kind,
    exitCode: e.exitCode, stopConfirmed: e.stopConfirmed, ...debugFacts(e.details) });
  if (!safe.reason && typeof e.message === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(e.message)) safe.reason = e.message;
  if (typeof e.code === 'string' && e.code.startsWith('SQLITE_CONSTRAINT') && typeof e.message === 'string') {
    const unique = /^(UNIQUE|NOT NULL) constraint failed: ([A-Za-z_][A-Za-z0-9_.]*(?:, [A-Za-z_][A-Za-z0-9_.]*)*)$/.exec(e.message);
    if (unique) { safe.constraint = unique[1] === 'UNIQUE' ? 'unique' : 'not_null'; safe.columns = unique[2]!.split(', '); }
    const check = /^CHECK constraint failed: ([A-Za-z_][A-Za-z0-9_]*)$/.exec(e.message);
    if (check) { safe.constraint = 'check'; safe.columns = [check[1]]; }
  }
  // Node may expose stack via its native accessor. Never invoke user getters.
  let stack = e.stack;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'stack');
    if (types.isNativeError(error) && nativeStackGetter && descriptor?.get === nativeStackGetter) {
      stack = nativeStackGetter.call(error);
    }
  } catch { /* Auxiliary diagnostics. */ }
  // Retain bounded code locations, never exception messages or absolute paths.
  if (typeof stack === 'string') {
    const locations = stack.slice(0, 16384).split('\n').slice(1, 9).flatMap(line => {
      const match = /[/\\]packages[/\\](?:core|host|cli)[/\\](?:src|dist)[/\\][^\n]*[/\\]([A-Za-z0-9_-]+\.[cm]?[jt]s):(\d{1,8}):(\d{1,8})\)?$/.exec(line.trim());
      return match ? [`${match[1]}:${match[2]}:${match[3]}`] : [];
    });
    if (locations.length) safe.source = locations;
  }
  if (e.cause) safe.cause = debugError(e.cause, depth + 1, seen);
  return safe;
}

export function debugScopeFrom(input: unknown): DebugScope {
  const facts = debugFacts(input);
  return Object.fromEntries(identities.filter(key => token(facts[key])).map(key => [key, facts[key]]));
}
export function runWithDebug<T>(sink: DebugSink, scope: DebugScope, work: () => T): T {
  const parent = contexts.getStore();
  return contexts.run({ sink, scope: { ...(parent?.sink === sink ? parent.scope : {}), ...debugScopeFrom(scope) },
    ...(parent?.sink === sink && parent.spanId ? { spanId: parent.spanId } : {}) }, work);
}
export function withDebugScope<T>(scope: DebugScope, work: () => T): T {
  const context = contexts.getStore();
  return context ? contexts.run({ ...context, scope: { ...context.scope, ...debugScopeFrom(scope) } }, work) : work();
}
export function debugEvent(event: string, facts?: unknown, phase = 'decision', error?: unknown): void {
  try {
    const context = contexts.getStore();
    if (!context || !context.sink.enabled(context.scope)) return;
    context.sink.emit({ ...context.scope, ...debugScopeFrom(facts) }, { event, phase, ...(context.spanId ? { parentSpanId: context.spanId } : {}),
      ...(facts ? { facts: debugFacts(facts) } : {}), ...(error ? { error: debugError(error) } : {}) });
  } catch { /* Diagnostics must never change business control flow. */ }
}
export function debugSpan<T>(event: string, work: () => T, facts?: unknown): T {
  const parent = contexts.getStore();
  if (!parent || !parent.sink.enabled(parent.scope)) return work();
  const spanId = randomUUID(), started = performance.now();
  const emit = (phase: string, value?: unknown, error?: unknown) => {
    try {
      parent.sink.emit({ ...parent.scope, ...debugScopeFrom(facts), ...debugScopeFrom(value) }, { event, phase, spanId,
        ...(parent.spanId ? { parentSpanId: parent.spanId } : {}), durationMs: Math.round(performance.now() - started),
        facts: debugFacts({ ...debugFacts(facts), result: value }), ...(error ? { error: debugError(error) } : {}) });
    } catch { /* Auxiliary diagnostics. */ }
  };
  emit('start');
  return contexts.run({ ...parent, scope: { ...parent.scope, ...debugScopeFrom(facts) }, spanId }, () => {
    try {
      const result = work();
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        // Observe without replacing the original Promise or its rejection.
        void (result as unknown as PromiseLike<unknown>).then(value => emit('end', value), error => emit('error', undefined, error));
      } else emit('end', result);
      return result;
    } catch (error) { emit('error', undefined, error); throw error; }
  });
}
