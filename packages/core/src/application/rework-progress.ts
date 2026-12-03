import { createHash } from 'node:crypto';
import { stableStringify } from '../ports/feature-plan.js';
export interface ReworkFailureObservation {
  readonly codeDigest: string; readonly policyDigest: string; readonly environment: unknown;
  readonly checks: readonly { readonly checkKey: string; readonly status: string; readonly exitCode: number | null;
    readonly signal: string | null; readonly timedOut: boolean; readonly outputTail: string | null }[];
}
/** Ignore process-specific paths, timings and counts; retain the failing assertion/diagnostic. */
function diagnostic(tail: string | null): string | null {
  if (tail === null) return null;
  return tail.split(/\r?\n/).filter(line => /(?:Error|Assertion|Missing confirmed test target|Required test target missing|expected |FAIL|failed)/i.test(line))
    .map(line => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\/tmp\/[^\s)]+/g, '<tmp>')
      .replace(/(?:\d+(?:\.\d+)?)(?:ms|s)\b/g, '<duration>').trim()).join('\n').slice(0, 8192);
}
export function reworkFailureFingerprint(value: ReworkFailureObservation): string | null {
  const failed = value.checks.filter(c => c.status === 'failed');
  if (!failed.length || value.checks.some(c => !['passed', 'failed'].includes(c.status))) return null;
  // Incomplete output must not be mistaken for evidence of an identical failure.
  if (failed.some(c => !diagnostic(c.outputTail))) return null;
  return createHash('sha256').update(stableStringify({ code: value.codeDigest, policy: value.policyDigest,
    environment: value.environment, checks: failed.map(c => ({ key: c.checkKey, exit: c.exitCode,
      signal: c.signal, timedOut: c.timedOut, diagnostic: diagnostic(c.outputTail) })).sort((a,b) => a.key.localeCompare(b.key)) })).digest('hex');
}
