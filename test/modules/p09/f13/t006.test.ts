import { describe, expect, it } from 'vitest';
import { CodexJsonlDecoder, createCodexEventProjector } from '../../../../packages/host/src/runtime/codex-runner-protocol.js';

const options = { request: { projectId: 'project', sessionId: 'session', invocationId: 'invocation' }, eventIdentityPrefix: 'codex.invocation' };

describe('Codex offline protocol evidence', () => {
  it('projects session, tool, reply and usage without exposing command or reply bodies', () => {
    const projector = createCodexEventProjector(options);
    const events = projector.project([
      { type: 'thread.started', thread_id: 'native-1' },
      { type: 'item.started', item: { type: 'command_execution', id: 'tool-1', command: 'synthetic-secret-command' } },
      { type: 'item.completed', item: { type: 'command_execution', id: 'tool-1', exit_code: 0 } },
      { type: 'item.completed', item: { type: 'agent_message', id: 'reply-1', text: 'synthetic-secret-reply' } },
      { type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } },
    ]);
    expect(events.map(item => item.event.kind)).toEqual(['diagnostic', 'tool_started', 'tool_finished', 'message', 'usage']);
    expect(events.map(item => item.event.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(events[0].nativeSessionId).toBe('native-1');
    expect(projector.terminalState()).toBe('completed');
    expect(JSON.stringify(events)).not.toContain('synthetic-secret');
  });

  it('fails closed on malformed JSON even when a success frame follows', () => {
    const decoder = new CodexJsonlDecoder({ maxLineBytes: 256, maxOutputBytes: 1024, maxEvents: 4, queueSize: 4 });
    expect(() => decoder.pushStdout(Buffer.from('{bad}\n'))).toThrowError(expect.objectContaining({ reason: 'invalid_json' }));
    expect(() => decoder.pushStdout(Buffer.from('{"type":"turn.completed"}\n'))).toThrowError(expect.objectContaining({ reason: 'consumer_closed' }));
    expect(decoder.read()).toBeNull();
  });

  it('keeps native failure distinct from completion', () => {
    const projector = createCodexEventProjector(options);
    projector.project([{ type: 'turn.failed' }]);
    expect(projector.terminalState()).toBe('failed');
    projector.project([{ type: 'turn.completed' }]);
    expect(projector.terminalState()).toBe('conflict');
  });
});
