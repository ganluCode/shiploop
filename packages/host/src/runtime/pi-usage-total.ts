import type { RuntimeUsageReport } from 'shiploop-core';

/** Native Pi emits one finalized usage report per request; callers deduplicate messages first. */
export function addPiRequestUsage(previous: RuntimeUsageReport | null, next: RuntimeUsageReport): RuntimeUsageReport {
  if (previous === null && next.accounting !== 'incremental') return next;
  const sum = (key: 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'
    | 'reasoningTokens' | 'providerTotalTokens' | 'costUsdMicros') => {
    const a = previous === null ? 0 : previous[key], b = next[key];
    const total = typeof a === 'number' && typeof b === 'number' ? a + b : null;
    return total !== null && Number.isSafeInteger(total) ? total : null;
  };
  const semantics = (key: 'cacheReadIncludedInInput' | 'cacheWriteIncludedInInput' | 'reasoningIncludedInOutput') =>
    previous === null || previous[key] === next[key] ? next[key] : undefined;
  return { basis: next.basis, inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'),
    cacheReadTokens: sum('cacheReadTokens'), cacheWriteTokens: sum('cacheWriteTokens'),
    reasoningTokens: sum('reasoningTokens'), providerTotalTokens: sum('providerTotalTokens'), costUsdMicros: sum('costUsdMicros'),
    cacheReadIncludedInInput: semantics('cacheReadIncludedInInput'), cacheWriteIncludedInInput: semantics('cacheWriteIncludedInInput'),
    reasoningIncludedInOutput: semantics('reasoningIncludedInOutput'),
    // This total is the current invocation's delta, including on native resume;
    // it never includes usage from the restored conversation's earlier requests.
    accounting: 'incremental', completeness: 'partial', coverage: 'partial', normalization: 'raw',
  };
}
