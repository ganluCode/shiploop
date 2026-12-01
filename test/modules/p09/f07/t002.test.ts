import { describe, expect, it, vi } from 'vitest';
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

// F-002 trusted preparation regression: no real filesystem, credentials or Runtime.
import { createHash } from 'node:crypto';
import { createHarnessPreparation } from '../../../../packages/core/src/application/harness-preparation.ts';
import type { HarnessCapabilities } from '../../../../packages/core/src/ports/harness-runtime.ts';
const capabilities: HarnessCapabilities = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'unsupported',
  permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } };
function preparationFixture() {
  const input = request();
  const prompt = 'approved prompt'; const inputManifest = '{"inputs":[]}';
  for (const [ref, body] of [[input.prompt, prompt], [input.inputManifest, inputManifest]] as const) {
    ref.contentHash = createHash('sha256').update(body).digest('hex'); ref.sizeBytes = Buffer.byteLength(body);
  }
  const environment = { MODEL_TOKEN: 'private-test-value' };
  const resolve = vi.fn(async (request: unknown) => ({ request, prompt, inputManifest, cwd: '/virtual/approved', environment }));
  const preparation = createHarnessPreparation({ capabilities, environmentNames: ['MODEL_TOKEN'], resolve });
  return { input, prompt, inputManifest, environment, resolve, preparation };
}
describe('F-002 trusted preparation', () => {
  it('resolves approved inputs without starting anything and keeps private values out of prepared snapshots', async () => {
    const f = preparationFixture(); const prepared = await f.preparation.prepare(f.input);
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.preparation.context(prepared, f.input)).toMatchObject({ prompt: f.prompt, inputManifest: f.inputManifest,
      cwd: '/virtual/approved', environment: { MODEL_TOKEN: 'private-test-value' } });
    expect(JSON.stringify(prepared)).not.toContain('private-test-value');
    expect(JSON.stringify(prepared)).not.toContain('/virtual/approved');
    expect(JSON.stringify(prepared)).not.toContain(f.prompt);
  });
  it('isolates request, capabilities and environment from mutations of their source objects', async () => {
    const f = preparationFixture(); const original = structuredClone(f.input);
    const prepared = await f.preparation.prepare(f.input);
    f.input.strategy.model = 'changed'; Reflect.apply(f.input.permissions.grants.push, f.input.permissions.grants, ['extra']); f.environment.MODEL_TOKEN = 'changed';
    expect(prepared.request).toEqual(original);
    expect(Object.isFrozen(prepared.request.permissions.grants)).toBe(true);
    expect(f.preparation.context(prepared, original).environment.MODEL_TOKEN).toBe('private-test-value');
    expect(Object.isFrozen(f.preparation.context(prepared, original).environment)).toBe(true);
    expect(() => f.preparation.context(prepared, f.input)).toThrow();
  });
  it('rejects forged, foreign-scope and invalidated preparation handles', async () => {
    const f = preparationFixture(); const prepared = await f.preparation.prepare(f.input);
    expect(() => f.preparation.context({ ...prepared }, f.input)).toThrow();
    expect(() => preparationFixture().preparation.context(prepared, f.input)).toThrow();
    f.preparation.invalidate(prepared);
    expect(() => f.preparation.context(prepared, f.input)).toThrow();
  });
  it('rejects project, Attempt, generation, owner, policy and input drift', async () => {
    const f = preparationFixture(); const prepared = await f.preparation.prepare(f.input);
    const mutations = [
      (x: ReturnType<typeof request>) => { x.projectId = 'other'; },
      (x: ReturnType<typeof request>) => { x.identity.attemptId = 'other'; },
      (x: ReturnType<typeof request>) => { x.executionVersion++; },
      (x: ReturnType<typeof request>) => { x.owner.hostInstanceId = 'other'; },
      (x: ReturnType<typeof request>) => { x.strategy.model = 'other'; },
      (x: ReturnType<typeof request>) => { x.prompt.contentHash = 'b'.repeat(64); },
    ];
    for (const mutate of mutations) {
      const changed = structuredClone(f.input); mutate(changed);
      expect(() => f.preparation.context(prepared, changed)).toThrow();
    }
  });
  it('rejects cross-project references and traversal before calling the trusted resolver', async () => {
    for (const change of ['project', 'path']) {
      const f = preparationFixture();
      if (change === 'project') f.input.prompt.projectId = 'other'; else f.input.cwd.relativePath = '../outside';
      await expect(f.preparation.prepare(f.input)).rejects.toThrow();
      expect(f.resolve).not.toHaveBeenCalled();
    }
  });
  it('fails closed for unavailable capabilities and missing required private environment', async () => {
    const f = preparationFixture();
    const unavailable = createHarnessPreparation({ capabilities: { ...capabilities, initialInput: 'unverified' },
      environmentNames: ['MODEL_TOKEN'], resolve: f.resolve });
    await expect(unavailable.prepare(f.input)).rejects.toThrow(); expect(f.resolve).not.toHaveBeenCalled();
    f.resolve.mockImplementation(async request => ({ request, prompt: f.prompt, inputManifest: f.inputManifest,
      cwd: '/virtual/approved', environment: {} as typeof f.environment }));
    await expect(f.preparation.prepare(f.input)).rejects.toThrow();
  });
  it('rejects changed resolver identities and corrupted or missing mandatory bodies', async () => {
    for (const change of ['identity', 'body', 'missing', 'cwd']) {
      const f = preparationFixture();
      f.resolve.mockImplementation(async request => ({ request: change === 'identity' ? { ...f.input, executionVersion: 2 } : request,
        prompt: change === 'body' ? 'corrupt' : change === 'missing' ? '' : f.prompt, inputManifest: f.inputManifest,
        cwd: change === 'cwd' ? '' : '/virtual/approved', environment: f.environment }));
      await expect(f.preparation.prepare(f.input)).rejects.toThrow();
    }
  });
  it('does not inherit Host environment or leak resolver errors and undeclared secrets', async () => {
    const f = preparationFixture();
    f.resolve.mockRejectedValue(new Error('private-test-value /private/core.db owner-token'));
    try { await f.preparation.prepare(f.input); throw new Error('expected rejection'); }
    catch (error) { expect(String(error)).toContain('preparation_resolution_failed');
      expect(JSON.stringify(error)).not.toContain('private-test-value'); expect((error as Error).cause).toBeUndefined(); }
    const empty = createHarnessPreparation({ capabilities, environmentNames: [], resolve: async request => ({ request,
      prompt: f.prompt, inputManifest: f.inputManifest, cwd: '/virtual/approved', environment: {} }) });
    const prepared = await empty.prepare(f.input); expect(empty.context(prepared, f.input).environment).toEqual({});
    const extra = createHarnessPreparation({ capabilities, environmentNames: [], resolve: async request => ({ request,
      prompt: f.prompt, inputManifest: f.inputManifest, cwd: '/virtual/approved', environment: f.environment }) });
    await expect(extra.prepare(f.input)).rejects.toThrow();
  });
});
