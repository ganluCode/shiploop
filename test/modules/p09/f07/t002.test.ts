import { describe, expect, it } from 'vitest';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';

const digest = 'a'.repeat(64);
const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`, kind: 'execution-input', purpose,
  version: 1, contentHash: digest, sizeBytes: 10, locator: `execution-inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' } });
function request(runtime = 'fake') {
  const owner = { principalId: 'principal-1', hostInstanceId: 'host-1' };
  const strategy = { runtime, provider: 'provider', model: 'model' };
  const permissions = { grants: [], isolation: 'trusted_project' };
  return { schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1,
    owner, identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1',
    strategy, prompt: ref('prompt'), inputManifest: ref('manifest'), cwd: { root: 'workspace', relativePath: '.' }, permissions,
    limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' },
    workAccess: { schemaVersion: 1, projectId: 'project-1', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1',
      invocationId: 'invocation-1', executionVersion: 1, owner, strategy: { ...strategy }, permissions,
      grantId: '11111111-1111-4111-8111-111111111111', policyDigest: digest,
      authentication: { status: 'ready', digest, sourceRef: '11111111-1111-4111-8111-111111111111', kind: 'environment' },
      resources: { digest, entries: [] } } };
}

describe('F-002 Work access runtime binding', () => {
  it('accepts matching registered strategy identities without discarding authorization evidence', () => {
    for (const runtime of ['fake', 'pi']) {
      const input = request(runtime);
      expect(validateRuntimeExecutionRequest(input).workAccess).toEqual(input.workAccess);
    }
  });
  it('rejects runtime identity drift', () => {
    const input = request();
    input.workAccess.strategy.runtime = 'pi';
    expect(() => validateRuntimeExecutionRequest(input)).toThrow();
  });
});
