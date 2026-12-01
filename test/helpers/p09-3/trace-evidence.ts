import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runScenarios, validateRunScenario } from '../p09-2/run-scenario-config.ts';
import { assessStoredRunScenario } from '../p09-2/scenario-evidence.ts';
import { assertScenarioFacts, type ScenarioFacts } from '../p09-2/run-scenario-assertions.ts';
import { verifyEvidenceArtifacts, type EvidenceArtifact } from '../p09-1/evidence-artifacts.ts';
import { sentinels } from '../p09-1/scenario-config.ts';

export const traceScenarios = runScenarios.map(s => ({ ...s, required: true, collector: 'loopback-otlp-http', initialState: 'not_run' } as const));
export function validateTracePlan(id: string) {
  validateRunScenario(id);
  return traceScenarios.find(s => s.id === id)!;
}
export interface TraceIdentity { commit: string; platform: string; node: string; scenario: typeof runScenarios[number]['id']; debug: boolean }
export interface TraceEvidence extends TraceIdentity {
  outcome: 'not_run' | 'passed' | 'fail'; collectorClosed?: boolean; connectionsClosed?: boolean; artifacts?: readonly EvidenceArtifact[];
}
export interface CapturedSpan {
  name: string; traceId: string; spanId: string; parentSpanId?: string; status: number; start: bigint; end: bigint;
  service?: string; attributes: Record<string, string | number | boolean>;
}
function scan(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.ok(Object.values(sentinels).every(s => !text.includes(s)), 'sensitive_trace_evidence');
}
function attributes(rows: unknown): CapturedSpan['attributes'] {
  assert.ok(Array.isArray(rows) && rows.length <= 64, 'invalid_otlp_attributes');
  const out: CapturedSpan['attributes'] = {};
  for (const row of rows) {
    assert.ok(row && typeof row.key === 'string' && row.key.length <= 200 && !Object.hasOwn(out, row.key), 'invalid_otlp_key');
    const v = row.value;
    if (typeof v?.stringValue === 'string') { assert.ok(v.stringValue.length <= 512); out[row.key] = v.stringValue; }
    else if (typeof v?.boolValue === 'boolean') out[row.key] = v.boolValue;
    else if (typeof v?.intValue === 'string' || typeof v?.intValue === 'number') {
      const n = Number(v.intValue); assert.ok(Number.isSafeInteger(n)); out[row.key] = n;
    } else if (typeof v?.doubleValue === 'number' && Number.isFinite(v.doubleValue)) out[row.key] = v.doubleValue;
    else throw Error('invalid_otlp_value');
  }
  return out;
}
/** Parse the actual OTLP/HTTP JSON request payload, not SDK mock callbacks. */
export function decodeOtlp(requests: readonly string[]): CapturedSpan[] {
  assert.ok(Array.isArray(requests) && requests.length > 0 && requests.length <= 256, 'missing_otlp_requests');
  const result: CapturedSpan[] = [];
  for (const body of requests) {
    assert.ok(typeof body === 'string' && Buffer.byteLength(body) <= 2 * 1024 * 1024); scan(body);
    const packet = JSON.parse(body);
    assert.ok(Array.isArray(packet.resourceSpans) && packet.resourceSpans.length <= 1024, 'invalid_otlp_packet');
    for (const resource of packet.resourceSpans) {
      const service = resource.resource?.attributes ? attributes(resource.resource.attributes)['service.name'] : undefined;
      assert.ok(Array.isArray(resource.scopeSpans));
      for (const scope of resource.scopeSpans) {
        assert.ok(Array.isArray(scope.spans));
        for (const span of scope.spans) {
          assert.ok(result.length < 4096 && typeof span.name === 'string' && span.name.startsWith('shiploop.'), 'invalid_otlp_span');
          assert.match(span.traceId, /^[0-9a-f]{32}$/); assert.ok(!/^0+$/.test(span.traceId));
          assert.match(span.spanId, /^[0-9a-f]{16}$/); assert.ok(!/^0+$/.test(span.spanId));
          if (span.parentSpanId) assert.match(span.parentSpanId, /^[0-9a-f]{16}$/);
          assert.match(span.startTimeUnixNano, /^\d+$/); assert.match(span.endTimeUnixNano, /^\d+$/);
          const start = BigInt(span.startTimeUnixNano), end = BigInt(span.endTimeUnixNano); assert.ok(start > 0n && end >= start);
          result.push({ name: span.name, traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId,
            start, end, status: span.status?.code ?? 0, service: typeof service === 'string' ? service : undefined, attributes: attributes(span.attributes ?? []) });
        }
      }
    }
  }
  assert.ok(new Set(result.map(s => `${s.traceId}:${s.spanId}`)).size === result.length, 'duplicate_exported_span');
  return result;
}

/** Facts come from the shared independent Git/SQLite/Host/CLI collector. This
 * assertion never derives a business result from a Span or a running label.
 */
export function assertTraceAgainstFacts(f: ScenarioFacts, requests: readonly string[], files: readonly { name: string; text: string }[]) {
  scan(files);
  const spans = decodeOtlp(requests);
  for (const span of spans) {
    const expectedStatus = span.attributes.status === 'succeeded' ? 1 : span.attributes.status === 'failed' ? 2 : 0;
    assert.equal(span.status, expectedStatus, 'trace_status_code_mismatch');
  }
  assert.ok(spans.every(s => s.service === 'shiploop-host'), 'wrong_trace_service');
  assert.ok(spans.every(s => s.attributes.projectId === f.projectId && s.attributes.featureId === f.featureId
    && (s.attributes.runId === undefined || s.attributes.runId === f.runId)), 'cross_run_trace_capture');
  const own = spans.filter(s => s.attributes.projectId === f.projectId && s.attributes.featureId === f.featureId && s.attributes.runId === f.runId);
  const logs = files.flatMap(file => file.text.split('\n').filter(Boolean).map(line => JSON.parse(line)));
  const diag = logs.find(row => row.event === 'fixture.telemetry.closed');
  assert.ok(diag?.commit === f.commit && diag.platform === 'darwin' && /^v(22|24|26)\./.test(diag.node) && diag.enabled === true && diag.closed === true && diag.failures === 0 && diag.dropped === 0, 'missing_or_failed_sdk_diagnostics');
  if (f.scenario === 'preflight-rejected') {
    assert.equal(own.length, 0);
    assert.ok(spans.some(s => s.name === 'shiploop.preflight' && s.attributes.projectId === f.projectId && s.attributes.status === 'failed'));
    assert.ok(!spans.some(s => s.name === 'shiploop.run')); return;
  }
  const one = (name: string, fields: Record<string, unknown> = {}) => {
    const found = own.filter(s => s.name === name && Object.entries(fields).every(([k, v]) => s.attributes[k] === v));
    assert.equal(found.length, 1, `missing_or_duplicate_${name}`); return found[0];
  };
  const root = one('shiploop.run'); assert.ok(!root.parentSpanId);
  const run = f.snapshot.runs.find(r => r.id === f.runId)!;
  if (f.scenario === 'manual-gate') assert.notEqual(root.attributes.status, 'succeeded');
  else assert.equal(root.attributes.status, run.status);
  const attempts = f.snapshot.attempts.filter(a => a.run_id === f.runId);
  const parentOf = (span: CapturedSpan, parent: CapturedSpan) => {
    assert.equal(span.traceId, parent.traceId); assert.equal(span.parentSpanId, parent.spanId); assert.ok(span.start >= parent.start);
  };
  let inputs = 0, outputs = 0;
  for (const a of attempts) {
    const attempt = one('shiploop.task_attempt', { attemptId: a.id, taskId: a.task_id }); parentOf(attempt, root);
    const session = one('shiploop.session', { attemptId: a.id, sessionId: a.session_id }); parentOf(session, attempt);
    assert.ok(f.durable.sessions.some(s => s.id === a.session_id && s.attempt_id === a.id && Number(s.recording_watermark) > 0), 'missing_actual_session');
    const summary = typeof a.usage_summary === 'string' ? JSON.parse(a.usage_summary) : a.usage_summary;
    // The scripted runtime emits both a usage event and the same final result.
    // They describe one call; known failed/cancelled consumption is retained.
    assert.equal(summary?.inputTokens, 11); assert.equal(summary?.outputTokens, 3);
    inputs += 11; outputs += 3;
    if (f.scenario !== 'manual-gate') {
      assert.equal(attempt.attributes.status, a.status);
      for (const s of [attempt, session]) {
        assert.equal(s.attributes['usage.inputTokens'], 11); assert.equal(s.attributes['usage.outputTokens'], 3);
        assert.equal(s.attributes['usage.overlapping'], true);
      }
    }
    assert.ok(logs.some(l => l.traceId === attempt.traceId && l.otelSpanId === attempt.spanId && l.attemptId === a.id), 'missing_structured_log_correlation');
  }
  if (f.scenario !== 'manual-gate') {
    assert.equal(root.attributes['usage.inputTokens'], inputs); assert.equal(root.attributes['usage.outputTokens'], outputs);
    assert.equal(root.attributes['usage.scope'], 'run');
  }
  for (const s of own) {
    if (s.name === 'shiploop.run' || s.name === 'shiploop.task_attempt' || s.name === 'shiploop.session') continue;
    const parent = s.attributes.attemptId && s.name !== 'shiploop.notification' && s.name !== 'shiploop.closeout'
      ? one('shiploop.task_attempt', { attemptId: s.attributes.attemptId }) : root;
    parentOf(s, parent);
    if (s.name === 'shiploop.verification') {
      const batch = f.durable.verification.find(b => b.id === s.attributes.verificationBatchId && b.run_id === f.runId);
      assert.ok(batch, 'trace_verification_without_batch');
      if (s.attributes.status === 'succeeded') assert.equal(batch.status, 'passed');
      if (batch.status === 'failed') { assert.equal(s.attributes.status, 'failed'); assert.equal(s.status, 2); }
    } else if (s.name === 'shiploop.git.commit') {
      assert.ok(f.snapshot.gitOperations.some(o => o.id === s.attributes.gitOperationId && o.run_id === f.runId && ['succeeded', 'no_change'].includes(String(o.status))), 'trace_commit_without_git_fact');
    } else if (s.name === 'shiploop.git.push') {
      assert.ok(f.durable.pushes.some(o => o.run_id === f.runId && s.attributes.gitOperationId?.toString().startsWith(String(o.operation_id) + ':') && o.status === 'succeeded'), 'trace_push_without_remote_fact');
    } else if (s.name === 'shiploop.closeout') {
      assert.ok(f.durable.closeouts.some(o => o.run_id === f.runId && o.status === 'completed'), 'trace_closeout_without_fact');
    } else if (s.name === 'shiploop.notification') {
      assert.ok(f.durable.notifications.some(o => o.id === s.attributes.deliveryId && o.status === 'delivered' && o.last_receipt), 'trace_notification_without_receipt');
      assert.ok(f.deliveries.some(d => d.deliveryId === s.attributes.deliveryId && d.attempt === s.attributes.attempt), 'missing_actual_delivery');
    } else throw Error('unexpected_run_stage_span');
  }
  const stageMap: Record<string, string> = { 'verification.finished': 'shiploop.verification', 'git.commit.completed': 'shiploop.git.commit',
    'git.push.completed': 'shiploop.git.push', 'feature.closeout.completed': 'shiploop.closeout', 'notification.delivered': 'shiploop.notification' };
  for (const node of f.nodes) {
    const name = stageMap[node.node]; if (!name) continue;
    assert.ok(own.some(s => s.name === name && (!node.attemptId || s.attributes.attemptId === node.attemptId)
      && (node.source.kind !== 'verification_batch' || s.attributes.verificationBatchId === node.source.operationId)
      && (node.source.kind !== 'git_operation' || s.attributes.gitOperationId === node.source.operationId)
      && (node.source.kind !== 'notification_delivery' || s.attributes.deliveryId === node.source.operationId)), 'missing_exported_business_stage');
  }
  if (['verification-failed', 'manual-gate'].includes(f.scenario)) assert.ok(!own.some(s => ['shiploop.git.commit', 'shiploop.git.push', 'shiploop.closeout'].includes(s.name) && s.attributes.status === 'succeeded'), 'blocked_successor_exported');
}

/** Checks digests AND replays both business/Trace assertions; labels alone cannot pass. */
export function assessTraceEvidence(e: Partial<TraceEvidence> | null, expected: TraceIdentity, directory: string): 'not_run' | 'fail' | 'inconclusive' | 'complete' {
  if (!e || e.outcome === 'not_run') return 'not_run';
  if (e.outcome === 'fail') return 'fail';
  if (e.outcome !== 'passed' || !/^[0-9a-f]{40}$/.test(expected.commit) || !/^v(22|24|26)\./.test(expected.node)
    || expected.platform !== 'darwin' || typeof expected.debug !== 'boolean'
    || !traceScenarios.some(s => s.id === expected.scenario)
    || (['commit', 'platform', 'node', 'scenario', 'debug'] as const).some(k => e[k] !== expected[k])
    || e.collectorClosed !== true || e.connectionsClosed !== true || !Array.isArray(e.artifacts)) return 'inconclusive';
  try {
    if (verifyEvidenceArtifacts(directory, ['otlp', 'diagnostics'], e.artifacts, Object.values(sentinels)).length) return 'inconclusive';
    const base = JSON.parse(readFileSync(join(directory, 'scenario-result.json'), 'utf8'));
    if (assessStoredRunScenario(base, expected, directory) !== 'complete') return 'inconclusive';
    const hostRef = base.artifacts.find((a: EvidenceArtifact) => a.observation === 'host');
    const host = JSON.parse(readFileSync(join(directory, hostRef.path), 'utf8')).value;
    const read = (kind: string) => {
      const ref = e.artifacts!.find(a => a.observation === kind)!;
      const envelope = JSON.parse(readFileSync(join(directory, ref.path), 'utf8'));
      assert.ok((['commit', 'platform', 'node', 'scenario', 'debug'] as const).every(k => envelope[k] === expected[k]));
      assert.equal(envelope.runId, host.facts.runId); return envelope.value;
    };
    const capture = read('otlp'), diagnostics = read('diagnostics');
    assert.equal(capture.transport, 'actual-loopback-otlp-http'); assert.equal(capture.failed, false);
    const closed = diagnostics.files.flatMap((file: { text: string }) => file.text.split('\n').filter(Boolean).map(line => JSON.parse(line))).find((row: { event?: string }) => row.event === 'fixture.telemetry.closed');
    assert.equal(closed?.node, expected.node); assert.equal(closed?.platform, expected.platform);
    assert.deepEqual(diagnostics.files, host.files); assert.deepEqual(diagnostics.inspected, host.inspected);
    assertScenarioFacts(host.facts, expected.commit, expected.scenario);
    assertTraceAgainstFacts(host.facts, capture.requests, diagnostics.files);
    return 'complete';
  } catch { return 'inconclusive'; }
}
