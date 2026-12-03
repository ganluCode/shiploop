/** Phase recovery lane: Core capability decisions + existing synthetic archive driver.
 * This explicitly does not claim native Claude resume or persistent Core source authorization.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { openBindingFixture } from '../p03-6/input-binding-fixture.ts';
import { SyntheticRecoveryDriver, syntheticCapabilities } from '../runtime-recovery/driver.ts';
import { SyntheticEventRecorder, SyntheticUsageLedger } from '../runtime-recovery/recording.ts';
import { decideRuntimeRecovery } from '../../../packages/core/src/ports/runtime-recovery.ts';
import type { RuntimeRecoveryRequest } from '../../../packages/core/src/ports/runtime-recovery.ts';
import type { ClaudeFaultScenario } from './scenarios.ts';
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export async function runRecoveryBoundary(scenario: ClaudeFaultScenario): Promise<string> {
  const f = await openBindingFixture();
  const root = join(f.box.root, 'claude-recovery-boundary'); mkdirSync(root, { mode: 0o700 });
  const source = new SyntheticRecoveryDriver(root);
  let next: SyntheticRecoveryDriver | undefined;
  const save = (name: string, value: unknown) => { const body = JSON.stringify(value, null, 2); const ref = join(root, name); writeFileSync(ref, body, { mode: 0o600 }); return { ref, sha256: sha(body) }; };
  const report: Record<string, unknown> = { scenario: scenario.id, status: 'not_run', cleanup: 'not_run',
    nativeClaude: 'not_run', scope: 'synthetic archive adapter boundary only; Core source authorization Phase coverage remains not_run' };
  let failure: unknown;
  try {
    const request: RuntimeRecoveryRequest = { schemaVersion: 1, projectId: f.projectId, sessionId: 'session-old', executionVersion: 1,
      identity: { purpose: 'work', runId: f.runId, taskId: 't-1', attemptId: 'attempt-old' }, invocationId: 'old-invocation',
      strategy: { runtime: 'synthetic', provider: 'test-provider', model: 'fake-model' }, recovery: { mode: 'new' } };
    source.begin(request, 'confirmed');
    source.execute({ requestId: 'old-request', toolCallId: 'old-tool', text: 'old-effect', identifiable: true });
    const archive = source.archive('conversation');
    const recorder = new SyntheticEventRecorder(root);
    for (const event of source.events()) recorder.append(event);
    const historicalWatermark = recorder.watermark;
    if (scenario.id !== 'old-writer') source.close();
    let resumed: RuntimeRecoveryRequest = { ...request, sessionId: 'session-new', executionVersion: 2, invocationId: 'new-invocation',
      identity: { ...request.identity, purpose: 'work', runId: f.runId, taskId: 't-1', attemptId: 'attempt-new' },
      recovery: { mode: 'required', kind: 'conversation', source: archive } };
    let decision: 'new' | 'resumed' | 'rejected' = 'rejected'; let starts = 0;
    let caps = syntheticCapabilities();
    if (scenario.id === 'required-unavailable' || scenario.id === 'authorized-new-fallback') {
      caps = { ...caps, capabilities: { ...caps.capabilities, conversationResume: { status: 'unverified', limits: ['not a native capability'] } } };
    }
    if (scenario.id === 'new') resumed = { ...resumed, recovery: { mode: 'new' } };
    if (scenario.id === 'authorized-new-fallback') resumed = { ...resumed, recovery: { mode: 'auto', kind: 'conversation', source: archive } };
    if (scenario.id === 'bad-archive') writeFileSync(join(root, 'artifacts', archive.nativeArchiveRef + '.json'), 'corrupt');
    const nextDriver = new SyntheticRecoveryDriver(root, caps);
    next = nextDriver;
    const coreCapabilityDecision = decideRuntimeRecovery(resumed, caps);
    if (['old-writer', 'bad-archive', 'unknown-stop'].includes(scenario.id)) {
      expect(() => nextDriver.begin(resumed, scenario.id === 'unknown-stop' ? 'unknown' : 'confirmed')).toThrow(
        scenario.id === 'old-writer' ? 'native_writer_busy' : scenario.id === 'bad-archive' ? 'source_digest_mismatch' : 'stop_unconfirmed');
    } else {
      const result = nextDriver.begin(resumed, 'confirmed'); expect(result).toEqual(coreCapabilityDecision);
      if (result.mode !== 'rejected') { starts++; decision = result.mode === 'resume' ? 'resumed' : 'new'; }
    }
    const ledger = new SyntheticUsageLedger();
    if (starts) {
      if (decision === 'resumed') {
        for (const event of nextDriver.events()) expect(recorder.append(event)).toBe('duplicate');
        expect(recorder.watermark).toBe(historicalWatermark);
        for (const usage of nextDriver.usage()) expect(ledger.add(usage)).toBe('historical');
      }
      nextDriver.execute({ requestId: 'new-request', toolCallId: 'new-tool', text: 'new-effect', identifiable: true });
      for (const event of nextDriver.events()) recorder.append(event);
      for (const usage of nextDriver.usage()) ledger.add(usage);
      expect(ledger.summary().tokens).toBe(7);
      for (const usage of nextDriver.usage()) ledger.add(usage);
      expect(ledger.summary().tokens).toBe(7);
    }
    const bytes = f.session.database.serialize(), ref = join(root, 'state.sqlite'); writeFileSync(ref, bytes, { mode: 0o600 });
    const evidence = { sqlite: { ref, sha256: sha(bytes) }, processes: save('processes.json', { launched: [], scope: 'synthetic-only' }),
      markers: save('launches.jsonl', { starts, decision, coreCapabilityDecision }), decision, starts, coreAuthorization: 'not_run',
      historyEventsAdded: 0, historyUsageAdded: 0, nativeClaudeVerified: false };
    report.evidence = evidence;
    // No Core Attempt/Session is created by a refused synthetic selection.
    expect(f.session.database.prepare('SELECT * FROM attempts').all()).toHaveLength(0);
    report.status = 'not_run';
    report.adapterBoundary = 'passed';
    report.blockers = ['Core-authorized recovery source and real Claude continuation are not covered by the synthetic driver'];
  } catch (error) { failure = error; report.status = 'failed'; report.error = error instanceof Error ? error.message : String(error); }
  finally {
    source.close(); next?.close();
    f.session.close(); report.cleanup = 'confirmed';
    report.retainedRoot = f.box.root; save('report.json', report);
  }
  if (failure !== undefined) throw failure;
  return join(root, 'report.json');
}
