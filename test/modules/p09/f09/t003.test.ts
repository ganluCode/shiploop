import { describe, expect, it } from 'vitest';
import {
  CodexJsonlDecoder,
  CodexProtocolError,
  createCodexEventProjector,
} from '../../../../packages/host/src/runtime/codex-runner-protocol.js';

const request = { projectId: 'project-1', sessionId: 'session-1', invocationId: 'invocation-1' } as const;
const event = (type: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type, ...extra }) + '\n';

function collect(decoder: CodexJsonlDecoder) {
  const values: unknown[] = [];
  for (;;) {
    const next = decoder.read();
    if (next === null) return values;
    values.push(next);
  }
}

describe('F09-T003 bounded Codex JSONL protocol', () => {
  it('decodes UTF-8 lines split across byte chunks and preserves multiple lines', () => {
    const decoder = new CodexJsonlDecoder({ maxLineBytes: 512, maxOutputBytes: 4096, maxEvents: 8, queueSize: 8 });
    const bytes = new TextEncoder().encode(event('thread.started', { thread_id: 'native-1' }) + event('message', { text: '你好' }));
    decoder.pushStdout(bytes.subarray(0, 7));
    decoder.pushStdout(bytes.subarray(7, 19));
    decoder.pushStdout(bytes.subarray(19));
    expect(collect(decoder)).toHaveLength(2);
    decoder.finishStdout();
    expect(decoder.diagnostics()).toEqual([]);
  });

  it('separates stderr diagnostics and reports malformed or truncated protocol input', () => {
    const decoder = new CodexJsonlDecoder({ maxLineBytes: 128, maxOutputBytes: 512, maxEvents: 4, queueSize: 4 });
    decoder.pushStderr(new TextEncoder().encode('warning: secret\n'));
    expect(decoder.read()).toMatchObject({ stream: 'stderr', diagnostic: 'stderr_line' });
    expect(() => decoder.pushStdout(new TextEncoder().encode('{bad}\n'))).toThrowError(expect.objectContaining({ reason: 'invalid_json' }));
    const truncated = new CodexJsonlDecoder({ maxLineBytes: 128, maxOutputBytes: 512, maxEvents: 4, queueSize: 4 });
    truncated.pushStdout(new TextEncoder().encode('{"type":"x"}'));
    expect(() => truncated.finishStdout()).toThrowError(expect.objectContaining({ reason: 'truncated_line' }));
  });

  it('bounds line, total output, event count and queue independently', () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const make = (overrides = {}) => new CodexJsonlDecoder({ maxLineBytes: 128, maxOutputBytes: 512, maxEvents: 4, queueSize: 4, ...overrides });
    expect(() => make({ maxLineBytes: 16 }).pushStdout(bytes(event('x', { value: 'this is long' })))).toThrowError(expect.objectContaining({ reason: 'line_limit' }));
    expect(() => make({ maxOutputBytes: 4 }).pushStdout(bytes(event('x')))).toThrowError(expect.objectContaining({ reason: 'output_limit' }));
    expect(() => make({ maxEvents: 1 }).pushStdout(bytes(event('x') + event('y')))).toThrowError(expect.objectContaining({ reason: 'event_limit' }));
    const queued = make({ queueSize: 1 });
    expect(() => queued.pushStdout(bytes(event('x') + event('y')))).toThrowError(CodexProtocolError);
    expect(queued.diagnostics()).toContain('queue_backpressure');
  });

  it('keeps partial stdout and stderr isolated, never exposing stderr bodies', () => {
    const decoder = new CodexJsonlDecoder({ maxLineBytes: 128, maxOutputBytes: 512, maxEvents: 4, queueSize: 4 });
    const bytes = (text: string) => new TextEncoder().encode(text);
    decoder.pushStdout(bytes('{"type":"x"'));
    decoder.pushStderr(bytes('private-'));
    decoder.pushStdout(bytes('}\n'));
    decoder.pushStderr(bytes('secret\n'));
    expect(collect(decoder)).toEqual([{type:'x'}, {stream:'stderr',diagnostic:'stderr_line',text:'stderr received'}]);
    decoder.finishStdout(); decoder.finishStderr();
  });

  it('fails closed after malformed data, including a later valid chunk', () => {
    const decoder = new CodexJsonlDecoder({ maxLineBytes: 128, maxOutputBytes: 512, maxEvents: 4, queueSize: 4 });
    expect(() => decoder.pushStdout(new TextEncoder().encode('{bad}\n'))).toThrowError(expect.objectContaining({ reason:'invalid_json' }));
    expect(() => decoder.pushStdout(new TextEncoder().encode(event('x')))).toThrowError(expect.objectContaining({ reason:'consumer_closed' }));
    expect(decoder.read()).toBeNull();
  });

  it('fails closed when flushing stderr exceeds queue capacity', () => {
    const decoder = new CodexJsonlDecoder({ maxLineBytes: 128, maxOutputBytes: 512, maxEvents: 4, queueSize: 1 });
    decoder.pushStdout(new TextEncoder().encode(event('x')));
    decoder.pushStderr(new TextEncoder().encode('secret fragment'));
    expect(() => decoder.finishStderr()).toThrowError(expect.objectContaining({ reason: 'queue_backpressure' }));
    expect(() => decoder.finishStderr()).toThrowError(expect.objectContaining({ reason: 'consumer_closed' }));
    expect(decoder.read()).toBeNull();
  });

  it('projects session, tool and message events with stable identities and monotonic sequence', () => {
    const projector = createCodexEventProjector({ request, eventIdentityPrefix: 'codex.invocation-1' });
    const projected = projector.project([
      { type: 'thread.started', thread_id: 'native-1' },
      { type: 'item.started', item: { type: 'command_execution', id: 'tool-1', command: 'cat secret' } },
      { type: 'item.completed', item: { type: 'command_execution', id: 'tool-1', exit_code: 0 } },
      { type: 'item.completed', item: { type: 'agent_message', id: 'message-1', text: 'model body' } },
      { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 3 } },
    ]);
    expect(projected.map(item => item.event.kind)).toEqual(['diagnostic', 'tool_started', 'tool_finished', 'message', 'usage']);
    expect(projected.map(item => item.event.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(projected[0].nativeSessionId).toBe('native-1');
    expect(projected[1].event.payload).toMatchObject({ toolCallId: 'tool-1', toolName: 'command_execution' });
    expect(JSON.stringify(projected)).not.toContain('cat secret');
    expect(JSON.stringify(projected)).not.toContain('model body');
  });

  it('deduplicates native updates, keeps unknown events bounded, and does not finish on tool/message completion', () => {
    const projector = createCodexEventProjector({ request, eventIdentityPrefix: 'codex.invocation-1', maxDiagnostics: 2 });
    const input = { type: 'item.completed', item: { type: 'command_execution', id: 'tool-1', exit_code: 0 } };
    projector.project([input, input, { type: 'future.event', payload: 'prompt secret' }, { type: 'item.completed', item: { type: 'agent_message', id: 'm', text: 'reply secret' } }]);
    expect(projector.projectedTerminal()).toBe(false);
    expect(projector.gaps()).toEqual(expect.arrayContaining(['unknown_event']));
    expect(projector.diagnostics().length).toBeLessThanOrEqual(2);
  });
});
