import { describe, expect, it } from 'vitest';
import {
  ClaudeStreamDecoder,
  ClaudeStreamMapper,
  CLAUDE_STREAM_MAX_RECORD_BYTES,
  mapClaudeStderr,
} from '../../../../packages/host/src/runtime/claude-stream-protocol.ts';

const init = (session_id = 'native-1') => ({ type: 'system', subtype: 'init', session_id });
const assistant = (text: string, session_id = 'native-1') => ({ type: 'assistant', session_id, message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text }] } });
const request = { projectId: 'project-1', sessionId: 'core-session-1', invocationId: 'invocation-1', executionVersion: 1 } as const;

function feed(decoder: ClaudeStreamDecoder, value: string, cuts: number[]) {
  const bytes = new TextEncoder().encode(value); const result: unknown[] = []; let offset = 0;
  for (const size of cuts) { const end = Math.min(bytes.length, offset + size); result.push(...decoder.push(bytes.subarray(offset, end))); offset = end; }
  result.push(...decoder.push(bytes.subarray(offset))); return result;
}

describe('P09-10 F-004 Claude stream protocol', () => {
  it('decodes split UTF-8, split records, multiple records and legal whitespace tail', () => {
    const decoder = new ClaudeStreamDecoder();
    const records = feed(decoder, `${JSON.stringify({ type: 'assistant', text: '你好🙂' })}\n${JSON.stringify({ type: 'result', subtype: 'success' })}\n  \n`, [1, 2, 1, 3, 2]);
    decoder.finish();
    expect(records).toEqual([{ type: 'assistant', text: '你好🙂' }, { type: 'result', subtype: 'success' }]);
  });

  it('maps session, reply, tools, permission and lifecycle without making stream EOF a terminal', () => {
    const mapper = new ClaudeStreamMapper({ request, eventIdentityPrefix: 'claude.invocation-1' });
    const output = [
      mapper.accept(init()),
      mapper.accept({ type: 'assistant', session_id: 'native-1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo ok' } }] } }),
      mapper.accept({ type: 'user', session_id: 'native-1', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok', is_error: false }] } }),
      mapper.accept({ type: 'permission', session_id: 'native-1', tool_use_id: 'tool-1', decision: 'allow' }),
    ].flatMap(value => value.events);
    expect(output.map(event => event.kind)).toEqual(['diagnostic', 'message', 'tool_started', 'tool_finished', 'diagnostic']);
    expect(output.every(event => event.eventId.startsWith('claude.invocation-1.'))).toBe(true);
    expect(mapper.finish()).toBeNull();
  });

  it('rejects native identity conflicts, malformed/truncated terminal records and duplicate terminals', () => {
    const mapper = new ClaudeStreamMapper({ request, eventIdentityPrefix: 'claude.invocation-1' });
    mapper.accept(init());
    expect(() => mapper.accept({ type: 'assistant', session_id: 'other', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: 'x' }] } })).toThrow('claude_session_identity_conflict');
    expect(() => mapper.accept({ type: 'result', session_id: 'native-1', subtype: 'success' })).toThrow('claude_terminal_requires_result');
    expect(() => mapper.accept({ type: 'result', session_id: 'native-1', subtype: 'success', result: 'done' })).not.toThrow();
    expect(() => mapper.accept({ type: 'result', session_id: 'native-1', subtype: 'success', result: 'done' })).toThrow('claude_duplicate_terminal');
    const decoder = new ClaudeStreamDecoder(); [...decoder.push(new TextEncoder().encode('{"type":"assistant"}'))]; expect(() => decoder.finish()).toThrow('claude_truncated_record');
  });

  it('bounds records/events/output, preserves first failure watermark, and redacts stderr diagnostics', () => {
    const mapper = new ClaudeStreamMapper({ request, eventIdentityPrefix: 'claude.invocation-1', maxEvents: 2, maxOutputBytes: 1000 });
    mapper.accept(init()); mapper.accept(assistant('ok'));
    expect(() => mapper.accept(assistant('overflow'))).toThrow('claude_event_limit');
    expect(() => { const decoder = new ClaudeStreamDecoder({ maxRecordBytes: 8 }); [...decoder.push(new TextEncoder().encode('{"long":true}\n'))]; }).toThrow('claude_record_overflow');
    const outputLimited = new ClaudeStreamMapper({ request, eventIdentityPrefix: 'claude.invocation-1', maxOutputBytes: 40 });
    outputLimited.accept(init()); expect(() => outputLimited.accept(assistant('ok'))).toThrow('claude_output_overflow');
    expect(mapClaudeStderr('secret-token: abc\nwarning')).toEqual({ code: 'claude_stderr', message: 'stderr received' });
    expect(mapper.watermark).toBe(2);
    expect(CLAUDE_STREAM_MAX_RECORD_BYTES).toBeGreaterThan(1000);
  });

  it('does not infer success from unknown terminal or ordinary stderr', () => {
    const mapper = new ClaudeStreamMapper({ request, eventIdentityPrefix: 'claude.invocation-1' }); mapper.accept(init());
    expect(() => mapper.accept({ type: 'result', session_id: 'native-1', subtype: 'mystery', result: 'success text' })).toThrow('claude_unknown_terminal');
    expect(mapClaudeStderr('permission denied')).toEqual({ code: 'claude_stderr', message: 'stderr received' });
  });
});
