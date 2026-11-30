import { ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Tracer } from '@opentelemetry/api';
import type { RunTraceSink } from 'shiploop-core';

/** Uses only an explicitly supplied instance tracer and explicit parent; no ambient/global context. */
export function createRunTraceSink(tracer: Tracer): RunTraceSink {
  return {
    start(input) {
      const parent = input.parent ? trace.setSpanContext(ROOT_CONTEXT, { ...input.parent, traceFlags: input.parent.sampled ? 1 : 0 }) : ROOT_CONTEXT;
      const span = tracer.startSpan(input.name, { startTime: input.at, attributes: { ...input.attributes },
        links: input.link ? [{ context: { ...input.link, traceFlags: input.link.sampled ? 1 : 0 } }] : [] }, parent);
      return {
        context() { const c = span.spanContext(); return { traceId: c.traceId, spanId: c.spanId, sampled: (c.traceFlags & 1) === 1 }; },
        event(name, at, attributes) { span.addEvent(name, { ...attributes }, at); },
        end(at, attributes) {
          span.setAttributes({ ...attributes });
          span.setStatus({ code: attributes.status === 'succeeded' ? SpanStatusCode.OK
            : attributes.status === 'failed' ? SpanStatusCode.ERROR : SpanStatusCode.UNSET });
          span.end(at);
        },
      };
    },
  };
}
