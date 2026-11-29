import type { TraceUsageReader, TraceUsageScope } from './run-trace-usage.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { projectRunObservation } from './run-observation.js';
import { projectTraceExportFields, projectTraceObservation } from './trace-observation.js';
import type { TraceObservationIds } from '../ports/trace-observation.js';
import type { RunTraceObserver, RunTraceSink, RunTraceSpan, RunTraceContext, RunTraceLimits, RunTraceAttributes } from '../ports/run-trace.js';

export const DEFAULT_RUN_TRACE_LIMITS: RunTraceLimits = Object.freeze({ maxActive: 1024, maxEnded: 2048, maxDedup: 4096,
  activeTtlMs: 86_400_000, endedTtlMs: 300_000, dedupTtlMs: 900_000 });
type Entry = { key: string; runKey: string; ids: TraceObservationIds; span: RunTraceSpan; context?: RunTraceContext;
  at: number; created: number; events: number };
type Ended = { ids: TraceObservationIds; context?: RunTraceContext; at: number; expires: number };
const increment = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, n + 1);
const runKey = (ids: TraceObservationIds) => ids.projectId && ids.runId ? JSON.stringify(['run', ids.projectId, ids.runId]) : undefined;
function identityKey(ids: TraceObservationIds): string | undefined {
  const root = runKey(ids);
  if (!root) return undefined;
  if (ids.taskId !== undefined || ids.attemptId !== undefined) return ids.taskId && ids.attemptId
    ? JSON.stringify(['task_attempt', ids.projectId, ids.runId, ids.taskId, ids.attemptId]) : undefined;
  return root;
}
const sessionKey = (ids: TraceObservationIds) => ids.projectId && ids.runId && ids.taskId && ids.attemptId && ids.sessionId
  ? JSON.stringify(['session', ids.projectId, ids.runId, ids.taskId, ids.attemptId, ids.sessionId]) : undefined;
const matches = (saved: TraceObservationIds, ids: TraceObservationIds) =>
  ['projectId', 'featureId', 'runId', 'taskId', 'attemptId', 'sessionId'].every(key => {
    const field = key as keyof TraceObservationIds;
    return ids[field] === undefined || saved[field] === ids[field];
  });
function validContext(value: RunTraceContext | undefined): RunTraceContext | undefined {
  if (!value || !/^[0-9a-f]{32}$/.test(value.traceId) || /^0+$/.test(value.traceId)
    || !/^[0-9a-f]{16}$/.test(value.spanId) || /^0+$/.test(value.spanId) || typeof value.sampled !== 'boolean') return undefined;
  return Object.freeze({ traceId: value.traceId, spanId: value.spanId, sampled: value.sampled });
}

/** A bounded projection of committed facts. No polling, execution, persistence or global context manager. */
export function createRunTraceObserver(options: { sink?: RunTraceSink; nowUtcMs?: () => number; limits?: Partial<RunTraceLimits>; readUsage?: TraceUsageReader } = {}): RunTraceObserver {
  const limits = { ...DEFAULT_RUN_TRACE_LIMITS };
  for (const name of Object.keys(limits) as (keyof RunTraceLimits)[]) {
    const value = options.limits?.[name];
    // Trusted configuration can lower limits, never remove the hard ceiling.
    if (value !== undefined && Number.isSafeInteger(value) && value > 0) limits[name] = Math.min(limits[name], value);
  }
  const now = options.nowUtcMs ?? Date.now;
  const active = new Map<string, Entry>(), ended = new Map<string, Ended>();
  const pending = new Map<string, { ids: TraceObservationIds; root: string; at: number; created: number }>();
  const dedup = new Map<string, { at: number; expires: number }>();
  const local = new AsyncLocalStorage<RunTraceContext | undefined>();
  let gaps = 0, failures = 0, closed = false, discardedThrough = -Infinity;
  const gap = () => { gaps = increment(gaps); };
  const failure = () => { failures = increment(failures); };
  function safe<T>(work: () => T): T | undefined {
    try {
      const result = work();
      if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result
        && typeof result.then === 'function') void Promise.resolve(result).catch(failure);
      return result;
    } catch { failure(); return undefined; }
  }
  // Once exact replay memory is lost, conservatively drop older starts/points and retain a gap.
  // This is a loss policy, not a cross-source ordering rule; known active results can still settle.
  function discard(at: number) { discardedThrough = Math.max(discardedThrough, at); gap(); }
  function remember(key: string, at: number) {
    if (dedup.has(key)) return;
    while (dedup.size >= limits.maxDedup) {
      const first = dedup.entries().next().value!; dedup.delete(first[0]); discard(first[1].at);
    }
    dedup.set(key, { at, expires: now() + limits.dedupTtlMs });
  }
  let usageInFlight = 0;
  const usageReads = new Set<(attributes: RunTraceAttributes) => void>();
  function end(entry: Entry, at: number, attributes: RunTraceAttributes, usageScope?: TraceUsageScope) {
    active.delete(entry.key);
    // Do not retain ended SDK Span objects (or their event buffers).
    while (ended.size >= limits.maxEnded) {
      const first = ended.entries().next().value!; ended.delete(first[0]); discard(first[1].at);
    }
    ended.set(entry.key, { ids: entry.ids, context: entry.context, at: Math.max(at, entry.at), expires: now() + limits.endedTtlMs });
    remember(`ended:${entry.key}`, Math.max(at, entry.at));
    const finish = (usage: RunTraceAttributes = {}) => safe(() => entry.span.end(Math.max(at, entry.at), { ...usage, ...attributes }));
    if (!usageScope || !options.readUsage) { finish(); return; }
    if (closed || usageInFlight >= Math.min(32, limits.maxActive)) {
      gap(); finish({ 'usage.gaps': closed ? 'reader_closed' : 'reader_capacity', 'usage.completeness': 'partial' }); return;
    }
    // Capture the reader snapshot immediately, but never await it on the business path.
    // Bounds include outstanding reads even after their Span left the active map.
    let done = false;
    const settle = (attrs: RunTraceAttributes) => {
      if (done) return;
      done = true; clearTimeout(timer); usageReads.delete(settle); finish(attrs);
    };
    const unavailable = (reason: string) => { if (done) return; gap(); settle({ 'usage.gaps': reason, 'usage.completeness': 'partial' }); };
    const timer = setTimeout(() => unavailable('reader_timeout'), 1000);
    timer.unref(); usageReads.add(settle); usageInFlight++;
    try {
      void options.readUsage(Object.freeze({ ...entry.ids }), usageScope).then(attrs => {
        usageInFlight--;
        if (attrs) settle(attrs); else unavailable('reader_unavailable');
      }, () => { usageInFlight--; unavailable('reader_unavailable'); });
    } catch { usageInFlight--; unavailable('reader_unavailable'); }
  }
  function sweep() {
    const time = now();
    for (const [key, entry] of pending) if (time - entry.created >= limits.activeTtlMs) {
      pending.delete(key); remember(`ended:${key}`, entry.at); discard(entry.at);
    }
    for (const entry of active.values()) if (time - entry.created >= limits.activeTtlMs) {
      end(entry, time, { status: 'interrupted', partial: true }); discard(time);
    }
    for (const [key, entry] of ended) if (time >= entry.expires) { ended.delete(key); discard(entry.at); }
    for (const [key, entry] of dedup) if (time >= entry.expires) { dedup.delete(key); discard(entry.at); }
  }
  function context(ids: TraceObservationIds): RunTraceContext | undefined {
    if (closed || !options.sink) return undefined;
    sweep();
    const key = ids.sessionId ? sessionKey(ids) : identityKey(ids), entry = key ? active.get(key) ?? ended.get(key) : undefined;
    if (!entry || !matches(entry.ids, ids)) { gap(); return undefined; }
    return entry.context;
  }
  function start(key: string, root: string, ids: TraceObservationIds, at: number, name: string,
    attributes: RunTraceAttributes, parent?: RunTraceContext) {
    if (active.has(key) || ended.has(key) || dedup.has(`ended:${key}`)) return;
    if (at <= discardedThrough || active.size + pending.size >= limits.maxActive) { remember(`ended:${key}`, at); gap(); return; }
    const span = safe(() => options.sink!.start({ name, at, attributes, ...(parent ? { parent } : {}) }));
    if (!span) { remember(`ended:${key}`, at); gap(); return; }
    const ctx = safe(() => validContext(span.context()));
    active.set(key, { key, runKey: root, ids, span, context: ctx, at, created: now(), events: 0 });
  }
  function point(entry: Entry, name: string, at: number, attributes: RunTraceAttributes) {
    if (at <= discardedThrough) { gap(); return; }
    if (entry.events >= 32) { gap(); return; }
    entry.events++;
    safe(() => entry.span.event(name, at, attributes));
  }
  return {
    observe(input) {
      if (closed || !options.sink) return;
      safe(() => {
        sweep();
        const p = projectRunObservation(input);
        if (!p.ok) { gap(); return; }
        const e = p.event, at = Date.parse(e.occurredAt), observation = projectTraceObservation(e);
        if (dedup.has(e.eventId)) return;
        remember(e.eventId, at);
        const ids = observation.identity.business, root = runKey(ids);
        if (e.node === 'execution.preflight.completed') {
          if (at <= discardedThrough) { gap(); return; }
          // Preflight before Run creation is a point in an independent context, never a synthetic Run.
          const parent = root ? context({ projectId: ids.projectId, featureId: ids.featureId, runId: ids.runId }) : undefined;
          const span = safe(() => options.sink!.start({ name: 'shiploop.preflight', at,
            attributes: { ...projectTraceExportFields(ids), point: true, ...(!parent ? { partial: true } : {}) }, ...(parent ? { parent } : {}) }));
          if (span) safe(() => span.end(at, { status: e.status }));
          return;
        }
        if (e.node === 'notification.delivered' || e.node === 'notification.delivery.finished') {
          if (e.source.kind !== 'notification_delivery') { gap(); return; }
          const key = JSON.stringify(['notification', e.source.streamId, e.source.operationId, e.source.channelId ?? '', e.source.attempt]);
          const parent = context({ projectId: ids.projectId, featureId: ids.featureId, runId: ids.runId });
          const startAt = e.durationMs !== undefined && at >= e.durationMs ? at - e.durationMs : at;
          start(key, root ?? key, ids, startAt, 'shiploop.notification', {
            ...projectTraceExportFields(ids), deliveryId: e.source.operationId,
            ...(e.source.channelId ? { channelId: e.source.channelId } : {}), attempt: e.source.attempt,
            ...(e.durationMs === undefined ? { point: true, partial: true } : {}), ...(!parent ? { partial: true } : {}),
          }, parent);
          const entry = active.get(key);
          if (entry) end(entry, at, { status: e.status,
            ...projectTraceExportFields({ errorCode: e.errorCode, durationMs: e.durationMs }),
            ...(e.nextAction ? { nextAction: e.nextAction } : {}), ...(e.durationMs === undefined ? { partial: true } : {}) });
          return;
        }
        if (e.node === 'verification.started' || e.node === 'verification.finished') {
          if (e.source.kind !== 'verification_batch') { gap(); return; }
          const key = JSON.stringify(['verification', e.source.streamId, e.source.operationId]);
          const scope = e.verificationScope ?? 'unknown';
          const parentIds = scope === 'task' && ids.taskId && ids.attemptId ? ids : scope === 'feature'
            ? { projectId: ids.projectId, featureId: ids.featureId, runId: ids.runId } : undefined;
          const parent = parentIds ? context(parentIds) : undefined;
          const attrs = { ...projectTraceExportFields(ids), verificationBatchId: e.source.operationId,
            verificationScope: scope, ...(!parent ? { partial: true } : {}) };
          if (e.node === 'verification.started') {
            if (e.observationOrigin !== 'recovered') start(key, root ?? key, ids, at, 'shiploop.verification', attrs, parent);
            return;
          }
          if (ended.has(key) || dedup.has(`ended:${key}`)) {
            // A later approval receipt is a gate fact, not another verification batch.
            if (e.status === 'waiting_manual' && parentIds) {
              const parentKey = identityKey(parentIds), parentEntry = parentKey ? active.get(parentKey) : undefined;
              if (parentEntry && matches(parentEntry.ids, parentIds)) point(parentEntry, 'verification.waiting_manual', at,
                { status: e.status, verificationBatchId: e.source.operationId, nextAction: 'review_approval' });
              else gap();
            }
            return;
          }
          let entry = active.get(key);
          if (!entry) {
            const startAt = e.durationMs !== undefined && at >= e.durationMs ? at - e.durationMs : at;
            start(key, root ?? key, ids, startAt, 'shiploop.verification',
              { ...attrs, ...(e.durationMs === undefined ? { point: true, partial: true } : {}),
                ...(e.observationOrigin === 'recovered' ? { recovery_fragment: true } : {}) }, parent);
            entry = active.get(key);
          }
          if (entry) {
            if (at < entry.at || !matches(entry.ids, ids)) { gap(); return; }
            end(entry, at, { status: e.status, ...projectTraceExportFields({ errorCode: e.errorCode, durationMs: e.durationMs }),
              ...(e.nextAction ? { nextAction: e.nextAction } : {}), ...(e.durationMs === undefined ? { partial: true } : {}) });
          }
          return;
        }
        if (e.node === 'git.commit.completed' || e.node === 'git.push.completed' || e.node === 'feature.closeout.completed') {
          const isCloseout = e.node === 'feature.closeout.completed';
          if (isCloseout ? e.source.kind !== 'feature_closeout' && e.source.kind !== 'state_event' : e.source.kind !== 'git_operation') { gap(); return; }
          if (e.source.kind !== 'feature_closeout' && e.source.kind !== 'git_operation' && e.source.kind !== 'state_event') return;
          const sourceId = e.source.kind === 'state_event' ? e.source.eventId : e.source.operationId;
          const key = JSON.stringify([e.node, e.source.streamId, sourceId, ...(isCloseout ? [e.source.sequence] : [])]);
          const parentIds = !isCloseout && ids.taskId ? ids : { projectId: ids.projectId, featureId: ids.featureId, runId: ids.runId };
          const parent = context(parentIds);
          const startAt = e.durationMs !== undefined && at >= e.durationMs ? at - e.durationMs : at;
          start(key, root ?? key, ids, startAt, isCloseout ? 'shiploop.closeout' : e.node === 'git.commit.completed' ? 'shiploop.git.commit' : 'shiploop.git.push',
            { ...projectTraceExportFields(ids), stage: e.stage,
              ...(isCloseout ? { closeoutId: sourceId } : { gitOperationId: sourceId }),
              ...(e.durationMs === undefined ? { point: true, partial: true } : {}), ...(!parent ? { partial: true } : {}) }, parent);
          const entry = active.get(key);
          if (entry) end(entry, at, { status: e.status, ...(e.deliveryOutcome ? { deliveryOutcome: e.deliveryOutcome } : {}),
            ...(e.closeoutStatus ? { closeoutStatus: e.closeoutStatus } : {}), ...(e.deliveryStatus ? { deliveryStatus: e.deliveryStatus } : {}),
            ...(e.nextAction ? { nextAction: e.nextAction } : {}), ...projectTraceExportFields({ errorCode: e.errorCode, durationMs: e.durationMs }),
            ...(e.durationMs === undefined ? { partial: true } : {}) });
          return;
        }
        if (e.node === 'session.started' || e.node === 'session.finished') {
          const key = sessionKey(ids);
          const parentIds = { ...ids, sessionId: undefined };
          const parentKey = identityKey(parentIds);
          if (!key || !ids.sessionId || !ids.taskId || !ids.attemptId || !root) { gap(); return; }
          if (e.node === 'session.started') {
            const parent = parentKey ? active.get(parentKey) : undefined;
            if (!parent || !matches(parent.ids, parentIds)) { gap(); return; }
            start(key, root, ids, at, 'shiploop.session', { ...projectTraceExportFields(ids), status: 'running', request_observation: 'unavailable' }, parent.context);
            return;
          }
          if (ended.has(key) || dedup.has(`ended:${key}`)) return;
          const entry = active.get(key);
          if (!entry) { remember(`ended:${key}`, at); gap(); return; }
          if (!matches(entry.ids, ids) || at < entry.at) { gap(); return; }
          end(entry, at, { status: e.status, ...projectTraceExportFields({ errorCode: e.errorCode, durationMs: e.durationMs }),
            ...(e.runtimeStatus === undefined ? {} : { runtimeStatus: e.runtimeStatus }),
            ...(e.recordingComplete === undefined ? {} : { recordingComplete: e.recordingComplete }),
            ...(e.stopConfirmed === undefined ? {} : { stopConfirmed: e.stopConfirmed }) }, 'session');
          return;
        }
        if (!root) { gap(); return; }
        const rootIds = { projectId: ids.projectId, phaseId: ids.phaseId, featureId: ids.featureId, runId: ids.runId };
        if (e.node === 'run.started' || e.node === 'run.resumed') {
          const entry = active.get(root);
          if (entry) {
            if (!matches(entry.ids, rootIds)) { gap(); return; }
            if (e.node === 'run.resumed') point(entry, e.node, at, { status: e.status });
            return;
          }
          start(root, root, rootIds, at, 'shiploop.run', { ...projectTraceExportFields(rootIds), status: 'running',
            ...(e.node === 'run.resumed' ? { recovery_fragment: true, partial: true } : {}) });
          const parent = active.get(root);
          if (parent) for (const [key, claim] of pending) if (claim.root === root) {
            pending.delete(key);
            if (matches(parent.ids, rootIds) && matches(claim.ids, rootIds)) start(key, root, claim.ids, claim.at, 'shiploop.task_attempt',
              { ...projectTraceExportFields(claim.ids), status: 'running' }, parent.context);
            else gap();
          }
          return;
        }
        if (e.node === 'task.claimed') {
          const key = identityKey(ids);
          const parent = active.get(root);
          if (!key || key === root || parent && !matches(parent.ids, rootIds)) { gap(); return; }
          if (!parent) {
            if (!pending.has(key) && !ended.has(root) && !dedup.has(`ended:${root}`) && !dedup.has(`ended:${key}`)
              && at > discardedThrough && active.size + pending.size < limits.maxActive) {
              pending.set(key, { ids, root, at, created: now() });
            } else if (!pending.has(key)) { remember(`ended:${key}`, at); gap(); }
            return;
          }
          start(key, root, ids, at, 'shiploop.task_attempt', { ...projectTraceExportFields(ids), status: 'running' }, parent.context);
          return;
        }
        if (e.node === 'run.finished') {
          for (const [key, claim] of pending) if (claim.root === root) { pending.delete(key); remember(`ended:${key}`, at); gap(); }
          const entry = active.get(root);
          if (entry && matches(entry.ids, rootIds)) {
            if (at < entry.at) { gap(); return; }
            for (const child of active.values()) if (child.key !== root && child.runKey === root) {
              end(child, at, { status: 'interrupted', partial: true }); gap();
            }
            end(entry, at, { status: e.status, ...(!['succeeded', 'failed', 'cancelled'].includes(e.status) ? { partial: true } : {}) }, 'run');
          } else { remember(`ended:${root}`, at); gap(); }
          return;
        }
        if (e.node.startsWith('run.') || e.node.startsWith('execution.')) {
          const entry = active.get(root);
          if (entry && matches(entry.ids, rootIds)) point(entry, e.node, at, { status: e.status });
          else gap();
        }
        // Other stages belong to their own consumers. Their success never ends a Run/Attempt.
      });
    },
    finishAttempt(input) {
      if (closed || !options.sink) return;
      safe(() => {
        sweep();
        // Reuse the frozen identity/source/time validator without defining a new observation node.
        const p = projectRunObservation({ ...input, schemaVersion: 1, node: 'task.claimed', status: 'succeeded' });
        if (!p.ok || !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(input.status)) { gap(); return; }
        const ids = projectTraceObservation(p.event).identity.business, key = identityKey(ids), at = Date.parse(p.event.occurredAt);
        if (!key || !ids.taskId || !ids.attemptId) { gap(); return; }
        const token = `result:${p.event.eventId}`;
        if (dedup.has(token) || ended.has(key) || dedup.has(`ended:${key}`)) return;
        remember(token, at);
        pending.delete(key);
        const entry = active.get(key);
        if (!entry) { remember(`ended:${key}`, at); gap(); return; }
        if (!matches(entry.ids, ids) || at < entry.at) { gap(); return; }
        end(entry, at, { status: input.status, ...(input.status === 'interrupted' ? { partial: true } : {}) }, 'attempt');
      });
    },
    context: ids => safe(() => context(ids)),
    withContext(identity, work) {
      const ctx = safe(() => context(identity));
      // Work is invoked exactly once, outside sink error isolation, preserving its return/exception.
      return local.run(ctx, work);
    },
    currentContext: () => closed ? undefined : local.getStore(),
    close() {
      if (closed) return;
      closed = true;
      for (const entry of active.values()) safe(() => end(entry, now(), { status: 'interrupted', partial: true }));
      if (pending.size) gap();
      for (const settle of usageReads) settle({ 'usage.gaps': 'reader_closed', 'usage.completeness': 'partial' });
      pending.clear(); active.clear(); ended.clear(); dedup.clear(); local.disable();
    },
    diagnostics() {
      safe(sweep);
      return Object.freeze({ active: active.size + pending.size, ended: ended.size, dedup: dedup.size, gaps, failures, closed });
    },
  };
}
