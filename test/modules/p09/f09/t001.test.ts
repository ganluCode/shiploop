import { describe, expect, it } from 'vitest';
import { createCodexPreflight, CODEX_PROTOCOL_CAPABILITIES } from '../../../../packages/host/src/runtime/codex-capabilities.js';
import type { RuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.js';

const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`, kind: 'execution-input', purpose, version: 1, contentHash: 'a'.repeat(64), sizeBytes: 10, locator: `execution-inputs/${purpose}`, mediaType: 'application/json', origin: { kind: 'artifact' as const } });
const request: RuntimeExecutionRequest = { schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1, owner: { principalId: 'owner-1', hostInstanceId: 'host-1' }, identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1', strategy: { runtime: 'codex', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'), cwd: { root: 'workspace', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' }, limits: { timeoutMs: 60000, maxEvents: 100, maxOutputBytes: 1024 }, recovery: { mode: 'new' } };
const caps = { initialInput: 'supported', cancel: 'unverified', stop: 'unverified', usage: 'unverified', permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unverified', checkpoint: 'unsupported' } } as const;
const probe = { available: true, version: '0.155.1', jsonl: 'supported', authentication: 'supported', capabilities: caps } as const;

describe('Codex preflight', () => {
  it('reports evidence conservatively for the inspected version', () => {
    expect(CODEX_PROTOCOL_CAPABILITIES.version).toBe('0.172.0');
    expect(CODEX_PROTOCOL_CAPABILITIES.events).toBe('unverified');
    expect(CODEX_PROTOCOL_CAPABILITIES.authentication.localLogin).toBe('unverified');
    expect(CODEX_PROTOCOL_CAPABILITIES.recovery.checkpoint).toBe('unsupported');
    expect(Object.isFrozen(CODEX_PROTOCOL_CAPABILITIES.authentication)).toBe(true);
  });
  it('freezes injected facts and prepared input without executing a process', () => {
    const mutable = structuredClone({ ...probe, capabilities: { ...caps, isolation: { ...caps.isolation } } });
    const preflight = createCodexPreflight(mutable);
    const prepared = preflight.prepare(request);
    mutable.capabilities.isolation.trusted_project = 'unverified' as 'supported';
    expect(prepared.capabilities.isolation.trusted_project).toBe('supported');
    expect(Object.isFrozen(prepared.request.identity)).toBe(true);
    expect(prepared.request.invocationId).toBe('invocation-1');
    expect(prepared.request.sessionId).toBe('session-1');
  });
  it('rejects an unverified authentication capability before execution', () => {
    expect(() => createCodexPreflight({ ...probe, authentication: 'unverified' }).prepare(request))
      .toThrowError(expect.objectContaining({ kind: 'authentication', reason: 'codex_authentication_unavailable' }));
  });
  it('rejects missing, incompatible, unknown and insufficient capabilities with stable diagnostics', () => {
    for (const [p, kind, reason] of [
      [{ ...probe, available: false }, 'missing_runtime', 'codex_cli_missing'],
      [{ ...probe, version: '0.155.2' }, 'configuration', 'codex_version_incompatible'],
      [{ ...probe, version: '0.172.1' }, 'configuration', 'codex_version_incompatible'],
      [{ ...probe, version: '0.172.0-alpha.1' }, 'configuration', 'codex_version_incompatible'],
      [{ ...probe, version: null }, 'configuration', 'codex_version_unknown'],
      [{ ...probe, jsonl: 'unverified' }, 'configuration', 'required_capability_unavailable'],
      [{ ...probe, capabilities: { ...caps, isolation: { trusted_project: 'unverified' } } }, 'permission', 'required_isolation_unavailable'],
    ] as const) {
      expect(() => createCodexPreflight(p).prepare(request)).toThrowError(expect.objectContaining({ kind, reason }));
    }
  });
});

 it('accepts the current stable Codex with the same independent capability gates', () => {
   expect(() => createCodexPreflight({ ...probe, version: '0.172.0' }).prepare(request)).not.toThrow();
   expect(() => createCodexPreflight({ ...probe, version: '0.172.0', authentication: 'unverified' }).prepare(request))
     .toThrowError(expect.objectContaining({ reason: 'codex_authentication_unavailable' }));
 });
