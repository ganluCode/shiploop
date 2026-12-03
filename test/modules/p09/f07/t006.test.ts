import { describe, it, expect } from 'vitest';
import { createHarnessExecutionScope } from '../../../../packages/core/src/application/harness-execution.ts';
import { validateRuntimeExecutionRequest } from '../../../../packages/core/src/ports/runtime-execution.ts';
import type { RuntimeSession } from '../../../../packages/core/src/application/runtime-execution.ts';
import type { RuntimeAdapterDescriptor } from '../../../../packages/core/src/ports/runtime-registry.ts';

const caps = { initialInput: 'supported', cancel: 'supported', stop: 'supported', usage: 'supported', permissions: {}, isolation: { trusted_project: 'supported' }, recovery: { conversation: 'unsupported', checkpoint: 'unsupported' } } as const;
const ref = (purpose: string) => ({ projectId: 'project-1', artifactId: `artifact-${purpose}`, kind: 'execution-input', purpose, version: 1, contentHash: 'a'.repeat(64), sizeBytes: 10, locator: `execution-inputs/${purpose}`, mediaType: 'text/plain', origin: { kind: 'artifact' } });
const request = validateRuntimeExecutionRequest({ schemaVersion: 1, projectId: 'project-1', featureId: 'feature-1', sessionId: 'session-1', executionVersion: 1, owner: { principalId: 'principal-1', hostInstanceId: 'host-1' }, identity: { purpose: 'work', runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1' }, invocationId: 'invocation-1', strategy: { runtime: 'fake', provider: 'provider', model: 'model' }, prompt: ref('prompt'), inputManifest: ref('manifest'), cwd: { root: 'workspace', relativePath: '.' }, permissions: { grants: [], isolation: 'trusted_project' }, limits: { timeoutMs: 1000, maxEvents: 10, maxOutputBytes: 1000 }, recovery: { mode: 'new' } });

describe('F-006 Harness usage observation', () => {
  it('exposes an isolated validated snapshot and uses the final result without adding reports', async () => {
    const usage = { basis: 'reported' as const, inputTokens: 10, outputTokens: 3, costUsdMicros: null, cacheReadTokens: 2, accounting: 'cumulative' as const, coverage: 'partial' as const };
    let finish!: (value: { schemaVersion: 1; terminal: 'failed'; reason: string; exitCode: number; signal: null; durationMs: number; usage: typeof usage; lastEventSequence: number }) => void;
    const result = new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
    const handle = { send: async () => ({ accepted: true, reason: null }), cancel: async () => ({ accepted: true, reason: null }), stop: async () => ({ schemaVersion: 1 as const, confirmed: false, checkedAtUtc: '2026-11-27T00:00:00.000Z', detail: null }), stopped: new Promise<never>(() => {}), events: { async *[Symbol.asyncIterator]() {} }, result, usage: async () => usage };
    const scope = createHarnessExecutionScope({ runtimeId: 'fake', maxExecutions: 1, capabilities: caps, adapter: { prepare: async request => ({ request, capabilities: caps }), start: async () => handle } }, () => ({} as RuntimeAdapterDescriptor), (_request, h) => ({ invocationId: 'invocation-1', result: h.result as Promise<import('../../../../packages/core/src/ports/runtime-execution.ts').RuntimeExecutionResult>, events: h.events as AsyncIterable<import('../../../../packages/core/src/ports/runtime-execution.ts').RuntimeEvent>, stopped: h.stopped as Promise<import('../../../../packages/core/src/ports/runtime-execution.ts').RuntimeStopEvidence>, cancel: h.cancel as import('../../../../packages/core/src/application/runtime-execution.ts').RuntimeSession['cancel'], query: () => ({ invocationId: 'invocation-1', eventsEnded: false, resultSettled: false, cancelAccepted: false, stopConfirmed: null }), diagnostics: () => [] } satisfies RuntimeSession));
    const session = await scope.start(request);
    const snapshot = await session.usage();
    expect(snapshot).toEqual(usage);
    expect(snapshot).not.toBe(usage);
    finish({ schemaVersion: 1, terminal: 'failed', reason: 'process_exit', exitCode: 1, signal: null, durationMs: 25, usage, lastEventSequence: 0 });
    await session.result;
    expect(await session.usage()).toEqual(usage);
  });
});
