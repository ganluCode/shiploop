import { expect, it } from 'vitest';
import * as runtime from '../../../../packages/host/src/runtime/index.ts';

it('exposes a disabled-by-default telemetry adapter without creating an exporter', async () => {
  const create = Reflect.get(runtime, 'createHostTelemetry');
  expect(create).toBeTypeOf('function');
  let calls = 0;
  const telemetry = create(undefined, { exporterFactory: () => { calls++; throw new Error('unexpected'); } });
  expect(telemetry.enabled).toBe(false);
  await telemetry.shutdown();
  expect(calls).toBe(0);
});

import { vi } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
const config = { enabled: true, collectorUrl: 'http://127.0.0.1:4318/v1/traces', sampleRatio: 1,
  maxQueueSize: 4, maxExportBatchSize: 2, scheduledDelayMs: 100, exportTimeoutMs: 50, shutdownTimeoutMs: 100 };
const factory = () => Reflect.get(runtime, 'createHostTelemetry');
it('exports sampled batches with an instance-local provider and static resources', async () => {
  const exporter = new InMemorySpanExporter();
  const t = factory()(config, { exporterFactory: () => exporter });
  const span = t.tracer.startSpan('run'); span.end(); await t.flush();
  expect(exporter.getFinishedSpans()).toHaveLength(1);
  expect(exporter.getFinishedSpans()[0].resource.attributes).toEqual({ 'service.name': 'shiploop-host' });
  await t.shutdown(); await t.shutdown();
});
it('does not export when sampling is zero and never installs a global provider', async () => {
  const exporter = new InMemorySpanExporter();
  const t = factory()({ ...config, sampleRatio: 0 }, { exporterFactory: () => exporter });
  t.tracer.startSpan('ignored').end(); await t.flush(); expect(exporter.getFinishedSpans()).toHaveLength(0);
  await t.shutdown();
});
it('degrades invalid config or exporter construction failure without disclosing secrets', async () => {
  const create = factory();
  const a = create({ ...config, collectorUrl: 'file:///private/token' }); expect(a.enabled).toBe(false);
  const b = create(config, { exporterFactory: () => { throw new Error('SECRET'); } });
  expect(b.enabled).toBe(false); expect(JSON.stringify(b.status())).not.toContain('SECRET'); await b.shutdown();
});
it('bounds a stuck export and shutdown, and handles late rejection without retrying', async () => {
  vi.useFakeTimers();
  try {
    let exports = 0; let stops = 0;
    const t = factory()(config, { exporterFactory: () => ({ export() { exports++; },
      shutdown() { stops++; return new Promise(() => {}); } }) });
    t.tracer.startSpan('a').end(); const flushing = t.flush();
    await vi.advanceTimersByTimeAsync(60); await flushing;
    const closing = t.shutdown(); await vi.advanceTimersByTimeAsync(110); await closing; await t.shutdown();
    expect(exports).toBe(1); expect(stops).toBe(1); expect(t.status().failures).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
it('isolates synchronous export throws, failed callbacks and shutdown rejection', async () => {
  for (const mode of ['throw', 'callback']) {
    const t = factory()(config, { exporterFactory: () => ({ export(_spans: unknown, done: (value: { code: number; error?: Error }) => void) {
      if (mode === 'throw') throw new Error('private auth'); done({ code: 1, error: new Error('private auth') });
    }, shutdown: async () => { throw new Error('private endpoint'); } }) });
    t.tracer.startSpan('a').end(); await t.flush(); await t.shutdown();
    expect(t.status().failures).toBeGreaterThan(0); expect(JSON.stringify(t.status())).not.toContain('private');
  }
});
it('caps queued spans while a slow exporter is busy and drops excess work', async () => {
  vi.useFakeTimers();
  try {
    const callbacks: ((x: { code: number }) => void)[] = []; let exported = 0;
    const t = factory()(config, { exporterFactory: () => ({ export(spans: unknown[], done: (x: {code:number}) => void) {
      exported += spans.length; callbacks.push(done);
    }, shutdown: async () => {} }) });
    for(let n=0;n<40;n++) t.tracer.startSpan('a').end();
    await vi.advanceTimersByTimeAsync(200);
    for(const callback of callbacks) callback({code:0});
    const closing = t.shutdown(); await vi.advanceTimersByTimeAsync(200); await closing;
    expect(exported).toBeLessThanOrEqual(6); expect(t.status().dropped).toBeGreaterThan(0);
  } finally { vi.useRealTimers(); }
});
it('isolates malformed trusted configuration access', async () => {
  const t = factory()(Object.defineProperty({}, 'enabled', { get() { throw new Error('SECRET'); } }));
  expect(t.enabled).toBe(false);
  expect(t.status().failures).toBeGreaterThan(0);
  expect(JSON.stringify(t.status())).not.toContain('SECRET');
  await t.shutdown();
});

it('isolates rejected async exporter calls without unhandled rejection', async () => {
  const t = factory()(config, { exporterFactory: () => ({ export: async () => { throw new Error('private async'); }, shutdown: async () => {} }) });
  t.tracer.startSpan('a').end(); await t.flush(); await t.shutdown();
  expect(t.status().failures).toBeGreaterThan(0);
});
