import { createHash } from 'node:crypto';
import { projectLogFields } from './structured-log.js';
import { RUN_OBSERVATION_CLOSEOUT_STATUSES, RUN_OBSERVATION_NEXT_ACTIONS, RUN_OBSERVATION_NODE_RULES, RUN_OBSERVATION_SCHEMA_VERSION } from '../ports/run-observation.js';
import type { RunObservationContext, RunObservationEvent, RunObservationNextAction, RunObservationNode, RunObservationProjection,
  RunObservationRuntimeStatus, RunObservationSource, RunObservationStatus, RunObservationDeliveryOutcome } from '../ports/run-observation.js';
import type { LogFields } from '../ports/structured-log.js';

const contextKeys = ['projectId', 'phaseId', 'featureId', 'taskId', 'runId', 'attemptId', 'sessionId',
  'batchId', 'errorCode', 'durationMs', 'executionVersion'] as const;
const envelopeKeys = ['schemaVersion', 'eventId', 'node', 'occurredAt', 'source', 'stage', 'status', 'nextAction', 'confirmation',
  'deliveryOutcome', 'commitSha', 'runtimeStatus', 'recordingComplete', 'stopConfirmed', 'verificationScope', 'observationOrigin',
  'verificationBatchId', 'gitOperationId', 'closeoutStatus', 'deliveryStatus'] as const;

/** Read only allowlisted own data attributes; never run accessors, toJSON or payload traversal. */
function data(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Reflect.ownKeys(input).length > 64
    || Object.getOwnPropertyDescriptor(input, 'toJSON')) throw new Error('invalid_run_observation');
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor) continue;
    if (!('value' in descriptor)) throw new Error('invalid_run_observation');
    if (descriptor.value !== undefined) result[key] = descriptor.value;
  }
  return result;
}
/** Reuse the delivered P09-1 identifier policy rather than creating another sanitizer. */
function identifier(value: unknown): string {
  const projected = projectLogFields({ operationId: value });
  if (!projected.ok || typeof value !== 'string' || projected.fields.operationId !== value) throw new Error('invalid_run_observation');
  return value;
}
function sequence(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error('invalid_run_observation');
  return value;
}
function sourceFrom(input: unknown): RunObservationSource {
  const raw = data(input, ['kind', 'streamId', 'eventId', 'operationId', 'channelId', 'claimGeneration', 'hostInstanceId', 'sequence', 'attempt']);
  const seq = sequence(raw.sequence);
  switch (raw.kind) {
    case 'host_hook': return Object.freeze({ kind: raw.kind, hostInstanceId: identifier(raw.hostInstanceId), sequence: seq });
    case 'state_event': return Object.freeze({ kind: raw.kind, streamId: identifier(raw.streamId), eventId: identifier(raw.eventId), sequence: seq });
    case 'git_operation':
    case 'feature_closeout':
    case 'verification_batch': return Object.freeze({ kind: raw.kind, streamId: identifier(raw.streamId), operationId: identifier(raw.operationId), sequence: seq });
    case 'notification_delivery': return Object.freeze({ kind: raw.kind, streamId: identifier(raw.streamId), operationId: identifier(raw.operationId),
      ...(raw.eventId === undefined ? {} : { eventId: identifier(raw.eventId) }),
      ...(raw.channelId === undefined ? {} : { channelId: identifier(raw.channelId) }),
      attempt: sequence(raw.attempt, 1),
      ...(raw.claimGeneration === undefined ? {} : { claimGeneration: sequence(raw.claimGeneration, 1) }), sequence: seq });
    default: throw new Error('invalid_run_observation');
  }
}
function identity(node: RunObservationNode, source: RunObservationSource): string {
  const key = source.kind === 'state_event' ? [source.kind, source.streamId, source.eventId]
    : source.kind === 'host_hook' ? [source.kind, source.hostInstanceId, source.sequence]
    : [source.kind, source.streamId, source.operationId,
      ...(source.kind === 'notification_delivery' ? [source.eventId ?? '', source.channelId ?? '', source.attempt, source.claimGeneration ?? ''] : []), source.sequence];
  // Tuple encoding avoids delimiter collisions; neither time nor optional correlation enrichments change identity.
  return `runobs_v1_${createHash('sha256').update(JSON.stringify([...key, node])).digest('hex')}`;
}
function requireSemantics(node: RunObservationNode, raw: Record<string, unknown>, source: RunObservationSource): void {
  if (node.startsWith('git.') && source.kind !== 'git_operation'
    || node.startsWith('verification.') && source.kind !== 'verification_batch'
    || node.startsWith('notification.') && source.kind !== 'notification_delivery') throw new Error('invalid_run_observation');
  if ((raw.verificationBatchId !== undefined || raw.gitOperationId !== undefined) && node !== 'feature.closeout.completed') throw new Error('invalid_run_observation');
  if (raw.verificationBatchId !== undefined) identifier(raw.verificationBatchId);
  if (raw.gitOperationId !== undefined) identifier(raw.gitOperationId);
  if (raw.closeoutStatus !== undefined && (node !== 'feature.closeout.completed'
    || !RUN_OBSERVATION_CLOSEOUT_STATUSES.includes(raw.closeoutStatus as never))) throw new Error('invalid_run_observation');
  if (raw.deliveryStatus !== undefined && (node !== 'feature.closeout.completed'
    || !['not_requested', 'pending', 'succeeded', 'failed'].includes(String(raw.deliveryStatus)))) throw new Error('invalid_run_observation');
  if (raw.deliveryOutcome !== undefined && (!node.startsWith('git.') || !['succeeded', 'no_change', 'failed', 'reconcile_required'].includes(String(raw.deliveryOutcome)))) throw new Error('invalid_run_observation');
  if (raw.commitSha !== undefined && (!node.startsWith('git.') || typeof raw.commitSha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(raw.commitSha))) throw new Error('invalid_run_observation');
  if (node === 'run.started' && (raw.confirmation !== 'execution_entered' || !raw.runId)) throw new Error('invalid_run_observation');
  if (node === 'notification.delivered' && raw.confirmation !== 'delivery_confirmed') throw new Error('invalid_run_observation');
  if (raw.confirmation !== undefined && !(node === 'run.started' && raw.confirmation === 'execution_entered')
    && !(node === 'notification.delivered' && raw.confirmation === 'delivery_confirmed')) throw new Error('invalid_run_observation');
  if (raw.runtimeStatus !== undefined && (node !== 'session.finished' || !['completed', 'error', 'cancelled', 'unknown'].includes(String(raw.runtimeStatus)))) {
    throw new Error('invalid_run_observation');
  }
  if ((raw.recordingComplete !== undefined || raw.stopConfirmed !== undefined) && node !== 'session.finished') {
    throw new Error('invalid_run_observation');
  }
  if (raw.recordingComplete !== undefined && typeof raw.recordingComplete !== 'boolean') throw new Error('invalid_run_observation');
  if (raw.stopConfirmed !== undefined && typeof raw.stopConfirmed !== 'boolean') throw new Error('invalid_run_observation');
  if (raw.verificationScope !== undefined && (!node.startsWith('verification.') || !['task', 'feature', 'unknown'].includes(String(raw.verificationScope)))) throw new Error('invalid_run_observation');
  if (raw.observationOrigin !== undefined && (!node.startsWith('verification.') || !['live', 'recovered'].includes(String(raw.observationOrigin)))) throw new Error('invalid_run_observation');
}

/** Pure, bounded safety boundary. It neither reads facts nor writes/logs/authorizes anything. */
export function projectRunObservation(input: unknown): RunObservationProjection {
  try {
    const raw = data(input, [...envelopeKeys, ...contextKeys]);
    if (raw.schemaVersion !== RUN_OBSERVATION_SCHEMA_VERSION) {
      return Object.freeze({ ok: false, code: 'unsupported_run_observation_version' });
    }
    if (typeof raw.node !== 'string' || !Object.hasOwn(RUN_OBSERVATION_NODE_RULES, raw.node)) throw new Error('invalid_run_observation');
    const node = raw.node as RunObservationNode, rule = RUN_OBSERVATION_NODE_RULES[node];
    const status = raw.status === undefined ? 'unknown' : raw.status;
    if (!rule.statuses.includes(status as RunObservationStatus) || raw.stage !== undefined && raw.stage !== rule.stage) throw new Error('invalid_run_observation');
    if (typeof raw.occurredAt !== 'string' || raw.occurredAt.length !== 24
      || new Date(raw.occurredAt).toISOString() !== raw.occurredAt) throw new Error('invalid_run_observation');
    if (raw.nextAction !== undefined && !RUN_OBSERVATION_NEXT_ACTIONS.includes(raw.nextAction as RunObservationNextAction)) throw new Error('invalid_run_observation');
    const context = data(raw, contextKeys), projected = projectLogFields(context);
    if (!projected.ok) throw new Error('invalid_run_observation');
    const executionVersion = context.executionVersion;
    if (executionVersion !== undefined && (typeof executionVersion !== 'number' || !Number.isSafeInteger(executionVersion) || executionVersion < 1)) throw new Error('invalid_run_observation');
    for (const key of Object.keys(context)) {
      if (key === 'executionVersion') continue;
      if ((projected.fields as Readonly<Record<string, unknown>>)[key] !== context[key]) throw new Error('invalid_run_observation');
    }
    const source = sourceFrom(raw.source), eventId = identity(node, source);
    if (raw.eventId !== undefined && raw.eventId !== eventId) throw new Error('invalid_run_observation');
    requireSemantics(node, raw, source);
    return Object.freeze({ ok: true, event: Object.freeze({ ...projected.fields,
      schemaVersion: RUN_OBSERVATION_SCHEMA_VERSION, eventId, node, occurredAt: raw.occurredAt, source,
      stage: rule.stage, status: status as RunObservationStatus,
      ...(executionVersion === undefined ? {} : { executionVersion }),
      ...(raw.nextAction !== undefined ? { nextAction: raw.nextAction as RunObservationEvent['nextAction'] } : {}),
      ...(raw.confirmation !== undefined ? { confirmation: raw.confirmation as RunObservationEvent['confirmation'] } : {}),
      ...(raw.deliveryOutcome !== undefined ? { deliveryOutcome: raw.deliveryOutcome as RunObservationDeliveryOutcome } : {}),
      ...(raw.commitSha !== undefined ? { commitSha: raw.commitSha as string } : {}),
      ...(raw.runtimeStatus !== undefined ? { runtimeStatus: raw.runtimeStatus as RunObservationRuntimeStatus } : {}),
      ...(raw.recordingComplete !== undefined ? { recordingComplete: raw.recordingComplete as boolean } : {}),
      ...(raw.stopConfirmed !== undefined ? { stopConfirmed: raw.stopConfirmed as boolean } : {}),
      ...(raw.closeoutStatus !== undefined ? { closeoutStatus: raw.closeoutStatus as RunObservationEvent['closeoutStatus'] } : {}),
      ...(raw.deliveryStatus !== undefined ? { deliveryStatus: raw.deliveryStatus as RunObservationEvent['deliveryStatus'] } : {}),
      ...(raw.verificationBatchId !== undefined ? { verificationBatchId: raw.verificationBatchId as string } : {}),
      ...(raw.gitOperationId !== undefined ? { gitOperationId: raw.gitOperationId as string } : {}),
      ...(raw.verificationScope !== undefined ? { verificationScope: raw.verificationScope as RunObservationEvent['verificationScope'] } : {}),
      ...(raw.observationOrigin !== undefined ? { observationOrigin: raw.observationOrigin as RunObservationEvent['observationOrigin'] } : {}),
    }) });
  } catch { return Object.freeze({ ok: false, code: 'invalid_run_observation' }); }
}

/** Comparable only in the same durable event stream, operation, delivery attempt or Host instance. */
export function compareRunObservationSources(a: RunObservationSource, b: RunObservationSource): -1 | 0 | 1 | null {
  if (a.kind !== b.kind) return null;
  if (a.kind === 'host_hook' && b.kind === 'host_hook') {
    if (a.hostInstanceId !== b.hostInstanceId) return null;
  } else if ('streamId' in a && 'streamId' in b) {
    if (a.streamId !== b.streamId) return null;
    if ('operationId' in a && 'operationId' in b && a.operationId !== b.operationId) return null;
    if (a.kind === 'notification_delivery' && b.kind === 'notification_delivery' && a.attempt !== b.attempt) return null;
    if (a.kind === 'notification_delivery' && b.kind === 'notification_delivery'
      && (a.eventId !== b.eventId || a.channelId !== b.channelId || a.claimGeneration !== b.claimGeneration)) return null;
  } else return null;
  return a.sequence === b.sequence ? 0 : a.sequence < b.sequence ? -1 : 1;
}

/**
 * P09-1 log summary. Log time remains write time; source identity and occurrence
 * time are carried in bounded facts for the controlled Run query. Old records
 * without these fields cannot be reconstructed and remain partial.
 */
export function runObservationLogFields(input: RunObservationEvent): Readonly<LogFields> | null {
  const projection = projectRunObservation(input);
  if (!projection.ok) return null;
  const event = projection.event, source = event.source;
  const fields = projectLogFields({ ...data(event, contextKeys), eventId: event.eventId,
    stage: event.stage, status: event.status, sequence: source.sequence,
    ...(source.kind === 'host_hook' ? { hostInstanceId: source.hostInstanceId } : {}),
    ...('operationId' in source ? { operationId: source.operationId } : {}),
    ...(source.kind === 'notification_delivery' ? { facts: { result: {
      deliveryId: source.operationId, attempt: source.attempt,
      ...(source.eventId === undefined ? {} : { sourceEventId: source.eventId }),
      ...(source.channelId === undefined ? {} : { channelId: source.channelId }),
      ...(source.claimGeneration === undefined ? {} : { claimGeneration: source.claimGeneration }),
    } } } : {}),
    ...(event.verificationBatchId ? { verificationBatchId: event.verificationBatchId } : {}),
    ...(event.gitOperationId ? { gitOperationId: event.gitOperationId } : {}),
    ...(event.verificationScope ? { verificationScope: event.verificationScope } : {}),
    ...(event.observationOrigin ? { observationOrigin: event.observationOrigin } : {}),
    ...(event.nextAction ? { facts: { result: {
      ...(source.kind === 'notification_delivery' ? { deliveryId: source.operationId, attempt: source.attempt,
        ...(source.eventId === undefined ? {} : { sourceEventId: source.eventId }),
        ...(source.channelId === undefined ? {} : { channelId: source.channelId }),
        ...(source.claimGeneration === undefined ? {} : { claimGeneration: source.claimGeneration }) } : {}),
      status: event.nextAction,
      ...(event.closeoutStatus === undefined ? {} : { closeoutStatus: event.closeoutStatus }),
      ...(event.deliveryStatus === undefined ? {} : { deliveryStatus: event.deliveryStatus }),
      ...(event.deliveryOutcome === undefined ? {} : { deliveryOutcome: event.deliveryOutcome }),
      ...(event.commitSha === undefined ? {} : { commitSha: event.commitSha }),
      ...(event.executionVersion === undefined ? {} : { executionVersion: event.executionVersion }),
      ...(event.recordingComplete === undefined ? {} : { recordingComplete: event.recordingComplete }),
      ...(event.stopConfirmed === undefined ? {} : { stopConfirmed: event.stopConfirmed }) } } } :
      event.runtimeStatus !== undefined || event.recordingComplete !== undefined || event.stopConfirmed !== undefined
        ? { facts: { result: { ...(event.deliveryOutcome === undefined ? {} : { deliveryOutcome: event.deliveryOutcome }),
          ...(event.commitSha === undefined ? {} : { commitSha: event.commitSha }),
          ...(event.executionVersion === undefined ? {} : { executionVersion: event.executionVersion }),
          ...(event.runtimeStatus === undefined ? {} : { runtimeStatus: event.runtimeStatus }),
          ...(event.recordingComplete === undefined ? {} : { recordingComplete: event.recordingComplete }),
          ...(event.stopConfirmed === undefined ? {} : { stopConfirmed: event.stopConfirmed }) } } } : {}),
  });
  if (!fields.ok) return null;
  const existingFacts = fields.fields.facts ?? {};
  const existingResult = existingFacts.result && typeof existingFacts.result === 'object' && !Array.isArray(existingFacts.result)
    ? existingFacts.result : {};
  const enriched = projectLogFields({ ...fields.fields, facts: { ...existingFacts, result: { ...existingResult,
    observationSourceKind: source.kind, observationOccurredAt: event.occurredAt,
    ...(source.kind === 'host_hook' ? { hostInstanceId: source.hostInstanceId } : { observationStreamId: source.streamId }),
    ...(source.kind === 'state_event' ? { observationSourceEventId: source.eventId } : {}),
    ...('operationId' in source ? { observationSourceOperationId: source.operationId } : {}),
    ...(source.kind === 'notification_delivery' ? { observationDeliveryAttempt: source.attempt,
      ...(source.eventId ? { observationSourceEventId: source.eventId } : {}),
      ...(source.channelId ? { observationChannelId: source.channelId } : {}),
      ...(source.claimGeneration === undefined ? {} : { observationClaimGeneration: source.claimGeneration }) } : {}),
    ...(event.confirmation ? { observationConfirmation: event.confirmation } : {}),
    ...(event.executionVersion === undefined ? {} : { executionVersion: event.executionVersion }),
    ...(event.runtimeStatus === undefined ? {} : { runtimeStatus: event.runtimeStatus }),
    ...(event.recordingComplete === undefined ? {} : { recordingComplete: event.recordingComplete }),
    ...(event.stopConfirmed === undefined ? {} : { stopConfirmed: event.stopConfirmed }),
    ...(event.closeoutStatus === undefined ? {} : { closeoutStatus: event.closeoutStatus }),
    ...(event.deliveryStatus === undefined ? {} : { deliveryStatus: event.deliveryStatus }),
    ...(event.deliveryOutcome === undefined ? {} : { deliveryOutcome: event.deliveryOutcome }),
    ...(event.commitSha === undefined ? {} : { commitSha: event.commitSha }),
  } } });
  return enriched.ok ? enriched.fields : null;
}
