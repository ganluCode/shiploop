import { describe, expect, it } from 'vitest';
import { createRunTraceObserver } from '../../../../packages/core/src/application/run-trace.js';
import { projectRunObservation } from '../../../../packages/core/src/application/run-observation.js';
import type { RunTraceAttributes, RunTraceSink } from '../../../../packages/core/src/ports/run-trace.js';

describe('notification trace', () => {
  it('associates a confirmed late delivery with its ended source run and deduplicates the receipt', () => {
    const spans: { name: string; parent?: string; attrs: RunTraceAttributes; end?: RunTraceAttributes }[] = [];
    const sink: RunTraceSink = { start(input) {
      const span = { name: input.name, parent: input.parent?.spanId, attrs: input.attributes, end: undefined as RunTraceAttributes | undefined };
      spans.push(span);
      const spanId = spans.length.toString(16).padStart(16, '0');
      return { context: () => ({ traceId: '1'.repeat(32), spanId, sampled: true }), event() {}, end(_at, attrs) { span.end = attrs; } };
    } };
    const observer = createRunTraceObserver({ sink, nowUtcMs: () => 3000 });
    const ids = { projectId: 'project', featureId: 'feature', runId: 'run' };
    const add = (input: object) => { const p = projectRunObservation(input); if (!p.ok) throw Error(p.code); observer.observe(p.event); return p.event; };
    add({ ...ids, schemaVersion: 1, node: 'run.started', status: 'running', confirmation: 'execution_entered', occurredAt: new Date(1000).toISOString(), source: { kind: 'state_event', streamId: 'stream', eventId: 'start', sequence: 1 } });
    add({ ...ids, schemaVersion: 1, node: 'run.finished', status: 'succeeded', occurredAt: new Date(2000).toISOString(), source: { kind: 'state_event', streamId: 'stream', eventId: 'finish', sequence: 2 } });
    const receipt = add({ ...ids, schemaVersion: 1, node: 'notification.delivered', status: 'succeeded', confirmation: 'delivery_confirmed', occurredAt: new Date(2500).toISOString(), source: { kind: 'notification_delivery', streamId: 'stream', operationId: 'delivery', channelId: 'local-results', attempt: 1, sequence: 1 } });
    observer.observe(receipt);
    expect(spans.filter(span => span.name === 'shiploop.notification')).toEqual([expect.objectContaining({ parent: '0000000000000001', attrs: expect.objectContaining({ deliveryId: 'delivery', channelId: 'local-results', attempt: 1 }), end: expect.objectContaining({ status: 'succeeded' }) })]);
  });
});
