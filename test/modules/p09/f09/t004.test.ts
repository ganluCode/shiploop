import { describe, expect, it } from 'vitest';
import { createCodexEventProjector } from '../../../../packages/host/src/runtime/codex-runner-protocol.js';

const options = { request: { projectId: 'p', sessionId: 's', invocationId: 'i' }, eventIdentityPrefix: 'codex.i' };

describe('Codex terminal evidence', () => {
  it('distinguishes verified completion from failure and rejects conflicting terminals', () => {
    const projector = createCodexEventProjector(options);
    expect(projector.terminalState()).toBeNull();
    projector.project([{ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } }]);
    expect(projector.terminalState()).toBe('completed');
    projector.project([{ type: 'turn.failed' }]);
    expect(projector.terminalState()).toBe('conflict');
    const failed = createCodexEventProjector(options);
    failed.project([{ type: 'turn.failed' }]);
    expect(failed.terminalState()).toBe('failed');
  });
});
