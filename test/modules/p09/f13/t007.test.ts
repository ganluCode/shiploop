import { describe, expect, it } from 'vitest';
import { ClaudeStreamDecoder, ClaudeStreamMapper, mapClaudeStderr } from '../../../../packages/host/src/runtime/claude-stream-protocol.js';
import { mapClaudeCliFailure } from '../../../../packages/host/src/runtime/claude-cli-contract.js';
import { normalizeClaudeResult } from '../../../../packages/host/src/runtime/claude-result-normalization.js';

describe('Claude 离线协议与诊断契约', () => {
  it('记录原生 Session、工具和结果，缺失用量保持未知', async () => {
    const mapper = new ClaudeStreamMapper({ request: { projectId: 'project', sessionId: 'session', invocationId: 'invocation', executionVersion: 1 }, eventIdentityPrefix: 'claude.invocation' });
    const init = mapper.accept({ type: 'system', subtype: 'init', session_id: 'native-1' });
    const tool = mapper.accept({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo ok' } }] } });
    const result = mapper.accept({ type: 'result', subtype: 'success', session_id: 'native-1', result: 'ok', duration_ms: 123 });
    expect(init.events[0]?.payload).toMatchObject({ code: 'claude.session_started' });
    expect(tool.events[0]?.kind).toBe('tool_started');
    expect(result.result).toMatchObject({ terminal: 'completed', providerSessionId: 'native-1', durationMs: 123, usage: null });
    const normalized = await normalizeClaudeResult({ sessionId: 'session', native: { sessionId: 'native-1', terminal: 'completed', reason: null, text: null, usage: null, durationMs: 123 }, process: { exitCode: 0, signal: null, durationMs: null, timedOut: false, cancelRequested: false } });
    expect(normalized.result).toMatchObject({ terminal: 'completed', durationMs: 123, usage: null });
    expect(normalized.usage.diagnostics).toContain('usage_missing');
  });

  it('拒绝损坏事件并对敏感诊断内容脱敏', () => {
    const decoder = new ClaudeStreamDecoder();
    expect(() => [...decoder.push(Buffer.from('{invalid}\n'))]).toThrowError(expect.objectContaining({ reason: 'claude_invalid_record' }));
    expect(JSON.stringify(mapClaudeStderr('synthetic-secret'))).not.toContain('synthetic-secret');
    for (const [input, reason] of [[{ code: 'authentication_required' }, 'claude_authentication_required'], [{ spawnCode: 'ENOENT' }, 'claude_cli_missing'], [{ code: 'version_incompatible' }, 'claude_cli_version_incompatible'], [{ exitCode: 1, stderr: 'synthetic-secret' }, 'claude_process_unknown_exit']] as const) {
      const error = mapClaudeCliFailure(input);
      expect(error.reason).toBe(reason);
      expect(JSON.stringify(error)).not.toContain('synthetic-secret');
    }
  });
});
