import { describe, expect, it, vi } from 'vitest';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { HarnessPrivateContext } from '../../../../packages/core/src/application/harness-preparation.ts';
import { createClaudeHarnessConnection } from '../../../../packages/host/src/runtime/claude-harness-adapter.ts';

const digest = 'a'.repeat(64);
const source = { schemaVersion: 1 as const, purpose: 'work' as const, kind: 'conversation' as const,
  sourceProjectId: 'project-1', sourceSessionId: 'session-old', sourceTaskId: 'task-1', sourceAttemptId: 'attempt-old',
  runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet', providerSessionId: 'native-old',
  nativeArchiveRef: 'archive-1', nativeFormat: 'claude-stream-json', nativeFormatVersion: '1', sourceDigest: digest };
function request(recovery: RuntimeExecutionRequest['recovery']): RuntimeExecutionRequest {
  const ref = { projectId: 'project-1', kind: 'execution-input', version: 1, contentHash: digest, sizeBytes: 1,
    locator: 'inputs/item', mediaType: 'text/plain', origin: { kind: 'artifact' as const } };
  return { schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-new', executionVersion: 2,
    owner: { principalId: 'owner-1', hostInstanceId: 'host-1' },
    identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-new' }, invocationId: 'invocation-new',
    strategy: { runtime: 'claude-cli', provider: 'anthropic', model: 'claude-sonnet' },
    prompt: { ...ref, artifactId: 'prompt', purpose: 'prompt' }, inputManifest: { ...ref, artifactId: 'manifest', purpose: 'input-manifest' },
    cwd: { root: 'work-root', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' },
    limits: { timeoutMs: 10_000, maxEvents: 100, maxOutputBytes: 100_000 }, recovery };
}
const context: HarnessPrivateContext = { prompt: 'p', inputManifest: 'm', cwd: '/work', environment: {}, toolEnvironment: {} };

describe('P09-10 F-008 Claude recovery boundary', () => {
  it.each(['required', 'auto'] as const)('rejects %s source at the direct connector when native continuation is unverified', async mode => {
    const start = vi.fn();
    await expect(createClaudeHarnessConnection({ request: request({ mode, kind: 'conversation', source }), context,
      deadline: Date.now() + 10_000, launch: { start }, eventIdentityPrefix: 'claude.invocation-new' }))
      .rejects.toMatchObject({ kind: 'configuration', reason: 'claude_recovery_unavailable' });
    expect(start).not.toHaveBeenCalled();
  });
});
