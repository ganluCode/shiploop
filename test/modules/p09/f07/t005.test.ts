import { describe, expect, it } from 'vitest';
import { createRuntimeExecutionService } from '../../../../packages/core/src/application/runtime-execution.ts';
import { createStaticRuntimeCapabilityCatalog } from '../../../../packages/core/src/ports/runtime-capabilities.ts';
import { createStaticRuntimeRegistry } from '../../../../packages/core/src/ports/runtime-registry.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';

const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`, kind: 'execution-input', purpose, version: 1, contentHash: 'a'.repeat(64), sizeBytes: 10, locator: `execution-inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' } });
const request = validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1, owner: { principalId: 'principal-1', hostInstanceId: 'host-1' }, identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'), cwd: { root: 'workspace', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' }, limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' } });

describe('F-005 runtime event boundary', () => {
  it('does not expose unknown native kind or payload through diagnostics', async () => {
    const secret = 'SECRET_MARKER_native_body';
    const handle = { events: { async *[Symbol.asyncIterator]() { yield { schemaVersion: 1, kind: secret, payload: { body: secret } }; } }, result: Promise.resolve({ schemaVersion: 1, terminal: 'completed', reason: null, exitCode: 0, signal: null, durationMs: 1, usage: null, lastEventSequence: 0 }), stopped: Promise.resolve({ schemaVersion: 1, confirmed: false, checkedAtUtc: '2026-11-27T00:00:00.000Z', detail: null }), cancel: async () => ({ accepted: true, reason: null }) };
    const configuration = createStaticRuntimeCapabilityCatalog([{ runtimeId: 'fake', providers: [{ providerId: 'provider', models: ['model'] }] }]);
    const registry = createStaticRuntimeRegistry([{ descriptor: { schemaVersion: 1, runtimeId: 'fake', contractVersion: 1, adapterVersion: 'test', providers: [{ providerId: 'provider', models: ['model'] }], permissionGrants: [], isolationModes: ['trusted_project'] }, adapter: { start: async () => handle } }], configuration);
    const session = await createRuntimeExecutionService({ configuration, registry }).start(request);
    for await (const _event of session.events) { /* unknown events are not forwarded */ }
    expect(session.diagnostics()).toEqual(['unknown_event']);
    expect(JSON.stringify(session.diagnostics())).not.toContain(secret);
  });
});
