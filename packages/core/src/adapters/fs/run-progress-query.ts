import { constants, existsSync, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { RUN_OBSERVATION_NODE_RULES } from '../../ports/run-observation.js';
import type { RunObservationEvent, RunObservationInput, RunObservationNode } from '../../ports/run-observation.js';
import { projectRunObservation } from '../../application/run-observation.js';
import { summarizeRunObservations, type RunObservationSnapshot } from '../../application/run-observation-summary.js';

const nodes = new Map(Object.keys(RUN_OBSERVATION_NODE_RULES).map(node => [`execution.progress.${node.replace(/\./g, '_')}`, node as RunObservationNode]));
const id = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

/** Decode only the explicitly projected observation fields; never return raw log bodies. */
export function decodeProgressObservation(raw: unknown): RunObservationEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const r = raw as Record<string, any>;
  const node = nodes.get(r.event);
  const f = r.facts?.result;
  if (!node || !f || typeof f !== 'object' || !Number.isSafeInteger(r.sequence)) return;
  const kind = f.observationSourceKind;
  const source = kind === 'host_hook' ? { kind, hostInstanceId: f.hostInstanceId, sequence: r.sequence }
    : kind === 'state_event' ? { kind, streamId: f.observationStreamId, eventId: f.observationSourceEventId, sequence: r.sequence }
      : ['git_operation', 'verification_batch', 'feature_closeout'].includes(kind) ? { kind, streamId: f.observationStreamId, operationId: f.observationSourceOperationId, sequence: r.sequence }
        : kind === 'notification_delivery' ? { kind, streamId: f.observationStreamId, operationId: f.observationSourceOperationId,
          attempt: f.observationDeliveryAttempt, sequence: r.sequence,
          ...(f.observationSourceEventId ? { eventId: f.observationSourceEventId } : {}),
          ...(f.observationChannelId ? { channelId: f.observationChannelId } : {}),
          ...(f.observationClaimGeneration === undefined ? {} : { claimGeneration: f.observationClaimGeneration }) } : undefined;
  if (!source) return;
  const input = { schemaVersion: 1, node, occurredAt: f.observationOccurredAt, source, eventId: r.eventId,
    status: r.status, ...(f.observationConfirmation ? { confirmation: f.observationConfirmation } : {}),
    ...Object.fromEntries(['projectId', 'phaseId', 'batchId', 'runId', 'featureId', 'taskId', 'attemptId', 'sessionId', 'errorCode', 'durationMs',
      'verificationBatchId', 'gitOperationId', 'verificationScope', 'observationOrigin'].filter(key => r[key] !== undefined).map(key => [key, r[key]])),
    ...Object.fromEntries(['executionVersion', 'recordingComplete', 'stopConfirmed', 'runtimeStatus', 'deliveryOutcome', 'commitSha', 'closeoutStatus', 'deliveryStatus'].filter(key => f[key] !== undefined).map(key => [key, f[key]])),
    ...(f.status ? { nextAction: f.status } : {}) } as RunObservationInput;
  const result = projectRunObservation(input);
  return result.ok ? result.event : undefined;
}

/** Bounded read of retained normal logs, preserving debug pagination separately. */
export async function readRunProgress(dataRoot: string, runId: string, batchId: string | undefined, snapshot: RunObservationSnapshot | undefined, after?: string) {
  const page = (events: RunObservationEvent[], gaps: string[]) => {
    const summary = summarizeRunObservations(runId, events.length > 512 ? [] : events, snapshot,
      events.length > 512 ? [...gaps, 'summary_observation_limit'] : gaps);
    const summaryGaps = events.length > 512 ? summary.gaps.filter(gap => gap !== 'observations_missing') : summary.gaps;
    const remaining = events.filter(event => !after || event.eventId > after);
    const nodes = remaining.slice(0, 100);
    return { ...summary, gaps: summaryGaps, nodes, observationCursor: nodes.at(-1)?.eventId ?? null, observationTruncated: remaining.length > nodes.length };
  };
  const observations = new Map<string, RunObservationEvent>(), conflicts = new Set<string>();
  const gaps = new Set<string>(['history_completeness_unknown']);
  if (!batchId || !id(batchId)) return page([], ['batch_identity_unavailable']);
  const logs = join(dataRoot, 'logs'), directory = join(logs, 'batches');
  try {
    if (!existsSync(directory)) return page([], ['progress_logs_missing']);
    for (const path of [logs, directory]) if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw Error('progress_directory_invalid');
    for (const suffix of ['.2', '.1', '']) {
      const path = join(directory, `${batchId}.jsonl${suffix}`);
      if (!existsSync(path)) continue;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024 + 4096) throw Error('progress_file_invalid');
        const text = await file.readFile('utf8');
        if (text && !text.endsWith('\n')) gaps.add('partial_tail');
        const lines = text.split('\n');
        if (!text.endsWith('\n')) lines.pop();
        for (const line of lines) {
          if (!line) continue;
          let raw: any;
          try { raw = JSON.parse(line); } catch { gaps.add('invalid_log_line'); continue; }
          if (raw?.runId !== runId || !nodes.has(raw?.event)) continue;
          const event = decodeProgressObservation(raw);
          if (!event) { gaps.add('legacy_or_invalid_observation'); continue; }
          if (snapshot && ((snapshot.projectId && event.projectId !== snapshot.projectId)
            || (snapshot.featureId && event.featureId !== snapshot.featureId) || event.batchId !== batchId)) {
            gaps.add('observation_identity_mismatch'); continue;
          }
          if (conflicts.has(event.eventId)) continue;
          const old = observations.get(event.eventId);
          if (old && JSON.stringify(old) !== JSON.stringify(event)) {
            observations.delete(event.eventId); conflicts.add(event.eventId); gaps.add('conflicting_observation');
          } else observations.set(event.eventId, event);
        }
      } finally { await file.close(); }
    }
  } catch { gaps.add('progress_read_unavailable'); }
  const ordered = [...observations.values()].sort((a, b) => a.eventId.localeCompare(b.eventId));
  return page(ordered, [...gaps]);
}
