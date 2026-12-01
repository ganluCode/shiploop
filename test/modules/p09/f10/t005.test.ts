import { describe, expect, it } from 'vitest';
import {
  normalizeClaudeResult,
  normalizeClaudeUsage,
  type ClaudeNativeTerminal,
  type ClaudeProcessFacts,
} from '../../../../packages/host/src/runtime/claude-result-normalization.ts';

const usage = (overrides: Partial<NonNullable<ClaudeNativeTerminal['usage']>> = {}) => ({
  basis: 'reported' as const,
  inputTokens: 100,
  outputTokens: 20,
  costUsdMicros: 7,
  cacheReadTokens: 30,
  cacheWriteTokens: null,
  reasoningTokens: null,
  providerTotalTokens: null,
  cacheReadIncludedInInput: true,
  cacheWriteIncludedInInput: false,
  reasoningIncludedInOutput: true,
  accounting: 'cumulative' as const,
  coverage: 'reported' as const,
  ...overrides,
});

const processFacts = (overrides: Partial<ClaudeProcessFacts> = {}): ClaudeProcessFacts => ({
  exitCode: 0, signal: null, durationMs: 120, timedOut: false, cancelRequested: false,
  ...overrides,
});

const terminal = (overrides: Partial<ClaudeNativeTerminal> = {}): ClaudeNativeTerminal => ({
  sessionId: 'native-session-1', terminal: 'completed', reason: null, text: 'safe result', usage: usage(),
  ...overrides,
});

describe('P09-10 F-005 Claude result normalization', () => {
  it('keeps a successful text from becoming completed when the supervised process exits non-zero', async () => {
    const published: string[] = [];
    const normalized = await normalizeClaudeResult({
      sessionId: 'core-session-1', native: terminal(), process: processFacts({ exitCode: 7 }),
      publishResult: async text => { published.push(text); return { reference: 'result-ref-1' }; },
    });
    expect(normalized.sessionId).toBe('core-session-1');
    expect(normalized.result).toMatchObject({ terminal: 'failed', reason: 'claude_process_unknown_exit', exitCode: 7, providerSessionId: 'native-session-1' });
    expect(normalized.result.lastEventSequence).toBeNull();
    expect(normalized.result.usage?.inputTokens).toBe(100);
    expect(published).toEqual([]);
  });

  it('maps authentication, missing CLI, permission, version, timeout and unknown facts without exposing raw errors', async () => {
    for (const [code, kind, reason] of [
      ['authentication_failed', 'authentication', 'claude_authentication_failed'],
      ['cli_missing', 'missing_runtime', 'claude_cli_missing'],
      ['permission_denied', 'permission', 'claude_permission_denied'],
      ['version_incompatible', 'configuration', 'claude_cli_version_incompatible'],
      ['timeout', 'timeout', 'claude_timeout'],
      ['something_else', 'process', 'claude_process_unknown_exit'],
    ] as const) {
      const normalized = await normalizeClaudeResult({
        sessionId: 'core-session-1', native: terminal({ terminal: 'failed', reason: 'native secret reason' }),
        process: processFacts({ exitCode: 1, errorCode: code, stderr: 'Bearer secret-token private detail' }),
      });
      expect(normalized.result.terminal).toBe(code === 'timeout' ? 'timed_out' : 'failed');
      expect(normalized.error).toMatchObject({ kind, reason });
      expect(JSON.stringify(normalized)).not.toContain('secret-token');
      expect(JSON.stringify(normalized)).not.toContain('private detail');
    }
  });

  it('retains the final watermark and partial facts for missing terminal, signal, cancel and timeout', async () => {
    const normalized = await normalizeClaudeResult({
      sessionId: 'core-session-1', native: null,
      process: processFacts({ exitCode: null, signal: 'SIGTERM', durationMs: 44, cancelRequested: true }),
      lastEventSequence: 19,
      observedUsage: usage({ inputTokens: 12, outputTokens: null }),
    });
    expect(normalized.result).toMatchObject({ terminal: 'cancelled', reason: 'claude_cancelled', signal: 'SIGTERM', durationMs: 44, lastEventSequence: 19 });
    expect(normalized.result.usage).toMatchObject({ inputTokens: 12, outputTokens: null });
  });

  it('uses one final cumulative observation, preserves nulls and marks ambiguous coverage unknown', () => {
    const result = normalizeClaudeUsage({
      sessionId: 'native-session-1',
      observations: [
        { key: 'request-1', kind: 'request', usage: usage({ inputTokens: 40, outputTokens: 8 }) },
        { key: 'snapshot-1', kind: 'message', usage: usage({ inputTokens: 100, outputTokens: 20 }) },
        { key: 'snapshot-1', kind: 'message', usage: usage({ inputTokens: 100, outputTokens: 20 }) },
      ],
      final: { key: 'final-1', usage: usage({ inputTokens: 100, outputTokens: 20, coverage: 'unknown' }) },
    });
    expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 20, coverage: 'unknown', accounting: 'cumulative' });
    expect(result.observationKeys).toEqual(['final-1']);
    expect(result.diagnostics).toContain('final_snapshot_supersedes_child_observations');
  });

  it('publishes only the trusted result body and exposes no native path or secret', async () => {
    const published: string[] = [];
    const normalized = await normalizeClaudeResult({
      sessionId: 'core-session-1', native: terminal({ text: 'answer secret-token' }), process: processFacts(),
      publishResult: async text => { published.push(text); return { reference: 'artifact-ref-1' }; },
    });
    expect(published).toEqual(['answer secret-token']);
    expect(normalized.publishedResultRef).toBe('artifact-ref-1');
    expect(normalized.result).not.toHaveProperty('resultPath');
    expect(normalized.result).not.toHaveProperty('claude');
  });
});
