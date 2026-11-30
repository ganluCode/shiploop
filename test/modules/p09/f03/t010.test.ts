import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { traceScenarios, validateTracePlan, assessTraceEvidence, decodeOtlp, assertTraceAgainstFacts } from '../../../helpers/p09-3/trace-evidence.ts';

const commit = 'a'.repeat(40);
const identity = { commit, platform: 'darwin', node: 'v22.19.0', scenario: 'push-enabled' as const, debug: false };
describe('T010 Phase Trace assets (offline contract only)', () => {
  it('requires the shared real-fact matrix and never claims model/Feishu or Phase completion', () => {
    expect(traceScenarios.map(s => s.id)).toEqual(['push-enabled', 'push-disabled', 'no-change', 'preflight-rejected', 'verification-failed', 'manual-gate']);
    for (const s of traceScenarios) {
      expect(validateTracePlan(s.id)).toMatchObject({ required: true, modelCalls: 0, notificationChannel: 'local-results',
        collector: 'loopback-otlp-http', initialState: 'not_run', debugModes: [false, true] });
    }
    expect(() => validateTracePlan('other')).toThrow();
  });
  it('keeps Task checks separate from the registered actual integration files', () => {
    const local = JSON.parse(readFileSync('test/index/phases/P09/features/P09-3/tasks/F-010.json', 'utf8'));
    const phase = JSON.parse(readFileSync('test/index/phases/P09/features/P09-3/f010-phase-integration.json', 'utf8'));
    expect(local.projects[0].tests).toEqual([{ file: 'test/modules/p09/f03/t010.test.ts', all: true, level: 'unit' }]);
    for (const s of traceScenarios) {
      const file = `test/modules/diagnostics/p09-3-trace-${s.id}-phase.test.ts`;
      expect(phase.projects[0].tests).toContainEqual({ file, all: true, level: 'integration' });
      expect(readFileSync(file, 'utf8')).toContain(`runTraceScenario('${s.id}'`);
    }
  });
  it('does not turn absent/unrun or failed evidence into a successful Phase', () => {
    expect(assessTraceEvidence(null, identity, '/nonexistent')).toBe('not_run');
    expect(assessTraceEvidence({ ...identity, outcome: 'not_run' }, identity, '/nonexistent')).toBe('not_run');
    expect(assessTraceEvidence({ ...identity, outcome: 'fail' }, identity, '/nonexistent')).toBe('fail');
  });
  it.each(['commit', 'platform', 'node', 'scenario', 'debug'])('rejects evidence bound to a different %s', key => {
    expect(assessTraceEvidence({ ...identity, outcome: 'passed', [key]: key === 'debug' ? true : 'wrong' }, identity, '/nonexistent')).toBe('inconclusive');
  });
  it('requires real captures and confirmed cleanup even for claimed passed outcomes', () => {
    expect(assessTraceEvidence({ ...identity, outcome: 'passed', collectorClosed: true, artifacts: [] }, identity, '/nonexistent')).toBe('inconclusive');
  });
  it('decodes actual OTLP attribute values and refuses malformed/unbounded identities', () => {
    const body = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'shiploop.run', traceId: '1'.repeat(32), spanId: '2'.repeat(16),
      startTimeUnixNano: '1000000', endTimeUnixNano: '2000000', attributes: [{ key: 'usage.inputTokens', value: { intValue: '11' } }], status: { code: 1 } }] }] }] });
    expect(decodeOtlp([body])[0]).toMatchObject({ name: 'shiploop.run', attributes: { 'usage.inputTokens': 11 } });
    expect(() => decodeOtlp([body.replace('1'.repeat(32), 'invalid')])).toThrow();
    expect(() => decodeOtlp(['{}'])).toThrow();
  });
});

// Synthetic frozen captures exercise the refusal rules only; never Phase proof.
function sample() {
  const f = { scenario: 'verification-failed', commit, projectId: 'p', featureId: 'f', runId: 'r',
    snapshot: { runs: [{ id: 'r', status: 'failed' }], attempts: [{ id: 'a', run_id: 'r', task_id: 't', session_id: 's', status: 'failed', usage_summary: JSON.stringify({ inputTokens: 11, outputTokens: 3 }) }], gitOperations: [] },
    durable: { sessions: [{ id: 's', attempt_id: 'a', recording_watermark: 5 }], verification: [{ id: 'v', run_id: 'r', status: 'failed' }], pushes: [], closeouts: [], notifications: [] },
    nodes: [{ node: 'verification.finished', attemptId: 'a', source: { kind: 'verification_batch', operationId: 'v' } }], deliveries: [] };
  const attrs = (extra: Record<string, unknown>): Record<string, unknown> => ({ projectId: 'p', featureId: 'f', runId: 'r', ...extra });
  const usage = { 'usage.inputTokens': 11, 'usage.outputTokens': 3, 'usage.overlapping': true };
  const spans = [
    { name: 'shiploop.run', id: '1', parent: '', attrs: attrs({ status: 'failed', ...usage, 'usage.scope': 'run' }), code: 2 },
    { name: 'shiploop.task_attempt', id: '2', parent: '1', attrs: attrs({ attemptId: 'a', taskId: 't', status: 'failed', ...usage }), code: 2 },
    { name: 'shiploop.session', id: '3', parent: '2', attrs: attrs({ attemptId: 'a', sessionId: 's', status: 'succeeded', ...usage }), code: 1 },
    { name: 'shiploop.verification', id: '4', parent: '2', attrs: attrs({ attemptId: 'a', verificationBatchId: 'v', status: 'failed' }), code: 2 },
  ];
  const files = [{ name: 'host.jsonl', text: [
    { traceId: '1'.repeat(32), otelSpanId: '2'.repeat(16), attemptId: 'a' },
    { event: 'fixture.telemetry.closed', enabled: true, closed: true, failures: 0, dropped: 0, commit, platform: 'darwin', node: 'v22.19.0' },
  ].map(v => JSON.stringify(v)).join('\n') }];
  const bodies = () => [JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shiploop-host' } }] }, scopeSpans: [{ spans: spans.map(s => ({
    name: s.name, traceId: '1'.repeat(32), spanId: s.id.repeat(16), parentSpanId: s.parent.repeat(16), startTimeUnixNano: '1000000', endTimeUnixNano: '2000000', status: { code: s.code },
    attributes: Object.entries(s.attrs).map(([key, value]) => ({ key, value: typeof value === 'number' ? { intValue: String(value) } : typeof value === 'boolean' ? { boolValue: value } : { stringValue: value } })),
  })) }] }] })];
  const check = () => assertTraceAgainstFacts(f as unknown as Parameters<typeof assertTraceAgainstFacts>[0], bodies(), files);
  return { f, spans, files, check };
}
it('checks failed consumption once per scope and rejects wrong lineage, totals, missing facts, fake success and diagnostics', () => {
  expect(() => sample().check()).not.toThrow();
  const mutations: ((s: ReturnType<typeof sample>) => void)[] = [
    s => { s.spans[2].parent = '1'; },
    s => { s.spans[0].attrs['usage.inputTokens'] = 22; },
    s => { s.spans[0].code = 1; },
    s => { s.f.durable.verification = []; },
    s => { s.spans.pop(); },
    s => { s.spans.push(s.spans[0]); },
    s => { s.spans[3].attrs.status = 'succeeded'; },
    s => { s.spans[3].name = 'shiploop.git.push'; s.spans[3].attrs.status = 'succeeded'; },
    s => { s.files[0].text = s.files[0].text.replace('"closed":true', '"closed":false'); },
    s => { s.files[0].text = s.files[0].text.replace('"failures":0', '"failures":1'); },
    s => { s.files[0].text = s.files[0].text.replace('"attemptId":"a"', '"attemptId":"other"'); },
    s => { s.files[0].text += '\n' + JSON.stringify({ output: 'P09_PRIVATE_OUTPUT_d29b' }); },
  ];
  for (const mutate of mutations) { const s = sample(); mutate(s); expect(() => s.check()).toThrow(); }
});
it('rejects sensitive sentinel values in raw OTLP payload bytes', () => {
  const s = sample(); s.spans[0].attrs.private = 'P09_PRIVATE_CREDENTIAL_e7b2';
  expect(() => s.check()).toThrow('sensitive_trace_evidence');
});
it('rejects an invalid trusted Host sink before opening a dataRoot', async () => {
  const { startHost } = await import('../../../../packages/host/src/runtime/host-startup.ts');
  await expect(startHost({ runTraceSink: {} } as unknown as Parameters<typeof startHost>[0])).rejects.toMatchObject({ details: { reason: 'trusted_trace_sink_required' } });
});
