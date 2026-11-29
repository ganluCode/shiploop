/** Trusted Host assembly only. Instance-local SDK; no global provider or auto instrumentation. */
import { INVALID_SPAN_CONTEXT, trace } from '@opentelemetry/api';
import type { Tracer } from '@opentelemetry/api';
import { BasicTracerProvider, BatchSpanProcessor, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-base';
import type { SpanExporter, SpanProcessor, ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPExporterBase } from '@opentelemetry/otlp-exporter-base';
import { createOtlpHttpExportDelegate, httpAgentFactoryFromOptions } from '@opentelemetry/otlp-exporter-base/node-http';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';

export interface HostTelemetryConfiguration {
  readonly enabled: boolean;
  readonly collectorUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly sampleRatio: number;
  readonly maxQueueSize: number;
  readonly maxExportBatchSize: number;
  readonly scheduledDelayMs: number;
  readonly exportTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
}
export interface HostTelemetry {
  readonly enabled: boolean;
  readonly tracer: Tracer;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  status(): Readonly<{ failures: number; dropped: number; closed: boolean; reason: string | null }>;
}
export interface HostTelemetryDependencies {
  /** Trusted injection only; never obtained from model text or a business request. */
  readonly exporterFactory?: (configuration: Readonly<HostTelemetryConfiguration>) => SpanExporter;
}
const noopSpan = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
const noopTracer: Tracer = {
  startSpan: () => noopSpan,
  startActiveSpan: ((...args: unknown[]) => {
    const callback = args[args.length - 1] as (span: typeof noopSpan) => unknown;
    return callback(noopSpan);
  }) as Tracer['startActiveSpan'],
};
const count = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, n + 1);
function configuration(value: unknown): HostTelemetryConfiguration | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const keys = ['enabled', 'collectorUrl', 'headers', 'sampleRatio', 'maxQueueSize', 'maxExportBatchSize',
    'scheduledDelayMs', 'exportTimeoutMs', 'shutdownTimeoutMs'];
  if (Object.keys(raw).some(key => !keys.includes(key)) || raw.enabled !== true) return null;
  const integer = (name: string, min: number, max: number) => Number.isSafeInteger(raw[name])
    && (raw[name] as number) >= min && (raw[name] as number) <= max;
  if (typeof raw.sampleRatio !== 'number' || !Number.isFinite(raw.sampleRatio) || raw.sampleRatio < 0 || raw.sampleRatio > 1
    || !integer('maxQueueSize', 1, 4096) || !integer('maxExportBatchSize', 1, raw.maxQueueSize as number)
    || !integer('scheduledDelayMs', 1, 60_000) || !integer('exportTimeoutMs', 1, 30_000)
    || !integer('shutdownTimeoutMs', 1, 30_000)) return null;
  if (typeof raw.collectorUrl !== 'string' || raw.collectorUrl.length > 2048) return null;
  try {
    const url = new URL(raw.collectorUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) return null;
  } catch { return null; }
  const headers: Record<string, string> = {};
  if (raw.headers !== undefined) {
    if (!raw.headers || typeof raw.headers !== 'object' || Array.isArray(raw.headers) || Object.keys(raw.headers).length > 16) return null;
    let bytes = 0;
    for (const [key, entry] of Object.entries(raw.headers)) {
      if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(key) || typeof entry !== 'string' || /[\r\n\0]/.test(entry)) return null;
      bytes += Buffer.byteLength(key) + Buffer.byteLength(entry); if(bytes > 16_384) return null;
      headers[key] = entry;
    }
  }
  return Object.freeze({ ...raw, headers: Object.freeze(headers) }) as unknown as HostTelemetryConfiguration;
}

/** SDK/export failure never blocks or rejects a business operation. No application data is read here. */
export function createHostTelemetry(value?: unknown, dependencies: HostTelemetryDependencies = {}): HostTelemetry {
  let failures = 0, dropped = 0, closed = false, reason: string | null = null;
  const failure = () => { failures = count(failures); reason = 'telemetry_degraded'; };
  const status = () => Object.freeze({ failures, dropped, closed, reason });
  const noop = (): HostTelemetry => ({ enabled: false, tracer: noopTracer,
    flush: async () => {}, shutdown: async () => { closed = true; }, status });
  // No exporter/provider/timer creation and no OTEL environment access on this path.
  let config: HostTelemetryConfiguration | null;
  try {
    if (value === undefined || (typeof value === 'object' && value !== null && Reflect.get(value, 'enabled') === false)) return noop();
    config = configuration(value);
  } catch { failure(); return noop(); }
  if (!config) { failure(); return noop(); }
  let exporter: SpanExporter;
  try {
    exporter = dependencies.exporterFactory?.(config) ?? new OTLPExporterBase<ReadableSpan[]>(
      createOtlpHttpExportDelegate({
        url: config.collectorUrl, headers: async () => ({ ...config.headers, 'Content-Type': 'application/json' }),
        timeoutMillis: config.exportTimeoutMs, concurrencyLimit: 1, compression: 'none',
        agentFactory: httpAgentFactoryFromOptions({ keepAlive: false, maxSockets: 1 }), userAgent: 'shiploop-host',
      }, JsonTraceSerializer));
  } catch { failure(); return noop(); }
  const bounded = (work: () => Promise<void>, ms: number): Promise<void> => new Promise(resolve => {
    let settled = false;
    const finish = (failed: boolean) => { if(settled) return; settled = true; clearTimeout(timer); if(failed) failure(); resolve(); };
    const timer = setTimeout(() => finish(true), ms);
    Promise.resolve().then(work).then(() => finish(false), () => finish(true));
  });
  let pending = 0;
  let exporterShutdown: Promise<void> | undefined;
  const guarded: SpanExporter = {
    export(spans, callback) {
      let done = false;
      const finish = (success: boolean) => { if(done) return; done = true; clearTimeout(timer);
        pending = Math.max(0, pending - spans.length); if(!success) failure();
        callback({ code: success ? 0 : 1 }); };
      const timer = setTimeout(() => finish(false), config.exportTimeoutMs);
      try {
        const returned: unknown = exporter.export(spans, result => finish(result.code === 0));
        if (returned && typeof returned === 'object' && 'then' in returned) {
          void Promise.resolve(returned).catch(() => finish(false));
        }
      } catch { finish(false); }
    },
    shutdown() { return exporterShutdown ??= bounded(() => exporter.shutdown(), config.shutdownTimeoutMs); },
  };
  const batch = new BatchSpanProcessor(guarded, { maxQueueSize: config.maxQueueSize,
    maxExportBatchSize: config.maxExportBatchSize, scheduledDelayMillis: config.scheduledDelayMs,
    exportTimeoutMillis: config.exportTimeoutMs + 1 });
  const processor: SpanProcessor = {
    onStart: () => {},
    onEnd(span) {
      if(closed) return;
      if(pending >= config.maxQueueSize) { dropped = count(dropped); return; }
      pending++; batch.onEnd(span);
    },
    forceFlush: () => batch.forceFlush(), shutdown: () => batch.shutdown(),
  };
  const provider = new BasicTracerProvider({ sampler: new TraceIdRatioBasedSampler(config.sampleRatio),
    resource: resourceFromAttributes({ 'service.name': 'shiploop-host' }), spanProcessors: [processor],
    spanLimits: { attributeCountLimit: 32, attributeValueLengthLimit: 512, eventCountLimit: 32, linkCountLimit: 16 },
    forceFlushTimeoutMillis: config.exportTimeoutMs + 2 });
  let shutdown: Promise<void> | undefined;
  return { enabled: true, tracer: provider.getTracer('shiploop-host'), status,
    flush: () => closed ? Promise.resolve() : bounded(() => provider.forceFlush(), config.exportTimeoutMs + 5),
    shutdown() {
      if (shutdown) return shutdown;
      closed = true;
      shutdown = bounded(() => provider.shutdown(), config.shutdownTimeoutMs);
      return shutdown;
    },
  };
}
