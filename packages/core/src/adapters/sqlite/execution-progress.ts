import type { SqliteStorageSession } from './session.js';
import { readGitPushObservationIdentity } from './git-push-observation.js';
import { confirmCloseoutReferences } from './feature-closeout-observation.js';
import { readFinalizationCloseoutReceipt } from './finalization-closeout-observation.js';
import { projectFinalizationCloseoutReceipt } from '../../application/finalization-closeout-observation.js';
import { readTaskEvidenceRunIds } from './task-evidence-runs.js';
import { notificationIdentity } from './notification-identity.js';
import { createProgressLogWriter } from '../fs/execution-progress-log.js';
import { createProgressEmitter } from '../../application/execution-progress-emitter.js';
import { summarizeLogTokens, projectLogFields } from '../../application/structured-log.js';
import { projectRunObservation } from '../../application/run-observation.js';
import { resolveProgressIdentity } from '../../application/execution-progress-identity.js';
import { projectCommittedProgressEvent } from '../../application/execution-progress-projection.js';
import { projectVerificationProgress, projectNotificationProgress } from '../../application/execution-progress-operation-facts.js';
import { projectVerificationReceipt, verificationScope } from '../../application/verification-observation.js';
import { projectGitPushReceipt } from '../../application/git-push-observation.js';
import { closeoutObservationId, projectCloseoutReceipt, type CloseoutObservationReceipt } from '../../application/feature-closeout-observation.js';
import { gitPushObservationId, type GitPushObservationReceipt } from '../../ports/auto-push.js';
import { verificationObservationId, type VerificationObservationReceipt } from '../../ports/verification-observation.js';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { RunObservationInput } from '../../ports/run-observation.js';
import type { RunTraceAttemptResult } from '../../ports/run-trace.js';
import { validateAttemptUsageSummary } from '../../ports/attempt-store.js';
import { createPinoStructuredLogger } from '../logging/pino-structured-log.js';
import { Writable } from 'node:stream';
import type { LogFields, StructuredLogger } from '../../ports/structured-log.js';

type EventRow = { sequence: number; id: string; aggregate_revision?: number; project_id: string | null; event_type: string; aggregate_type: string;
  aggregate_id: string; run_id: string | null; attempt_id: string | null; execution_stage: string | null;
  payload: string; occurred_at: number };
type AttemptOwner = { id: string; project_id: string; feature_id: string; run_id: string; task_id: string; session_id: string | null };
type RunOwner = { run: RunRow; taskId?: string; attemptId?: string; sessionId?: string };
type GitFact = { id: string; project_id: string; feature_id: string; run_id: string; attempt_id: string | null;
  revision: number; operation_type: string; execution_version?: number; status?: string; actual_commit?: string | null; duration_ms?: number | null; reason_code?: string | null; receipt?: string | null };
type VerificationFact = { id: string; revision: number; feature_id: string; run_id: string; task_id: string; attempt_id: string;
  status: string; started_at: number | null; ended_at: number | null; operation?: string; execution_version?: number;
  source_rowid?: number; environment_summary?: string };
type NotificationFact = { result_id: string; result_sequence: number; project_id: string; delivery_id: string;
  attempt: number; outcome: string; occurred_at: number; receipt: string | null; failure_reason: string | null;
  delivery_status: string; channel_id: string; claim_generation: number; event_id: string; event_sequence: number; event_type: string;
  aggregate_type: string; aggregate_id: string; run_id: string | null; attempt_id: string | null; execution_stage: string | null; payload: string };

type RunRow = { id: string; project_id: string; feature_id: string; batch_id: string; status: string; reason: string | null };
type ActiveRow = { id: string; project_id: string; run_id: string; task_id: string; execution_stage: string;
  session_status: string | null; started_at: number | null; recording_watermark: number | null;
  activity_kind: string | null; activity_at: number | null; held: number; done: number; total: number };

const safe = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : 'unknown';
const NODE_LABELS: Readonly<Record<string, string>> = {
  'workspace.cleanup_evaluated': 'Workspace cleanup',
  'workspace.operation_updated': 'Workspace operation',
  'execution.run.dispatched': 'Run queued', 'execution.run.resumed': 'Resume requested',
  'execution.run.paused': 'Pause requested', 'execution.run.cancelling': 'Cancellation requested',
  'execution.run.cancelled': 'Run cancelled', 'execution.run.ended': 'Run ended',
  'task.claimed': 'Task claimed', 'task.attempt.updated': 'Attempt updated',
  'task.terminal': 'Task result', 'task.action_required': 'Owner action required',
  'feature.finalized': 'Feature delivered', 'feature.finalization_blocked': 'Feature closeout blocked',
  'integration.plan.updated': 'Integration updated', 'git.repair.updated': 'Git repair updated',
  'verification.batch.updated': 'Verification updated',
  'git.operation.registered': 'Git operation started', 'git.operation.settled': 'Git operation settled',
};

/** Reads committed metadata only. Never opens transcripts, refreshes leases or dispatches work. */
export function createExecutionProgressLog(options: {
  session: SqliteStorageSession; dataRoot: string; nowUtcMs?: () => number; onError?: () => void;
  logger?: StructuredLogger; mirrorLogger?: StructuredLogger; structuredEnabled?: boolean; textEnabled?: boolean;
  /** Stable opaque namespace for observation source identities; never a filesystem path. */
  streamId?: string; onGap?: (code: string, source?: Readonly<LogFields>) => void;
  onObservation?: (event: import('../../ports/run-observation.js').RunObservationEvent) => unknown;
  onAttemptResult?: (result: RunTraceAttemptResult) => unknown;
}) {
  const db = options.session.database;
  const writer = createProgressLogWriter(options.dataRoot);
  const output = options.logger || options.structuredEnabled === false ? undefined : createPinoStructuredLogger({
    destination: new Writable({ write(chunk: Buffer, _encoding, done) {
      try {
        const line = chunk.toString('utf8').trimEnd();
        const record = JSON.parse(line) as { batchId?: unknown };
        if (typeof record.batchId !== 'string') throw Error('progress_batch_invalid');
        writer.appendStructured(record.batchId, line);
      } catch { unavailable('progress_output_unavailable'); }
      done();
    } }),
  });
  const emitFileSummary = createProgressEmitter({ logger: options.logger ?? output?.logger,
    append: writer.appendBatch, structuredEnabled: options.structuredEnabled, textEnabled: options.textEnabled, onError: () => unavailable('progress_output_unavailable') });
  const emitOperationalSummary = createProgressEmitter({ logger: options.mirrorLogger, textEnabled: false,
    structuredEnabled: options.structuredEnabled, onError: () => unavailable('progress_output_unavailable') });
  const emitSummary: typeof emitFileSummary = summary => { emitFileSummary(summary); emitOperationalSummary(summary); };
  const now = options.nowUtcMs ?? Date.now;
  let cursor: number | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let failed = false;
  let nextHeartbeat = 0;
  let verificationHighWater: number | null = null;
  const states = new Map<string, string>();
  const observedSources = new Set<string>();
  const hookHostId = randomUUID();
  let hookSequence = 0;
  const observedRunStates = new Map<string, string>();
  const resumeRequests = new Set<string>();
  const streamId = options.streamId ?? `root_${createHash('sha256').update(resolve(options.dataRoot)).digest('hex')}`;
  const gaps = new Set<string>();
  const gapSources: Readonly<LogFields>[] = [];
  function gap(code: string, source: LogFields = {}) {
    if (gaps.size >= 16 || gaps.has(code)) return;
    gaps.add(code);
    const projected = projectLogFields(source);
    if (projected.ok && projected.fields.eventId) gapSources.push(projected.fields);
    try { options.onGap?.(code, projected.ok ? projected.fields : undefined); } catch { /* auxiliary */ }
  }
  function unavailable(code: string) {
    if (gaps.has(code)) return;
    gap(code); try { options.onError?.(); } catch { /* auxiliary */ }
  }
  function attemptFields(projectId: string, attemptId: string, historical = false): LogFields {
    try {
      const columns = new Set((db.prepare('PRAGMA table_info(attempts)').all() as { name: string }[]).map(c => c.name));
      const wanted = ['session_id', 'status', 'execution_stage', 'error_kind', 'duration_ms', 'usage_summary'].filter(c => columns.has(c));
      if (!wanted.length) return { attemptId };
      const row = db.prepare(`SELECT ${wanted.join(',')} FROM attempts WHERE id=? AND project_id=?`).get(attemptId, projectId) as Record<string, unknown> | undefined;
      if (!row) return { attemptId };
      const usage = typeof row.usage_summary === 'string' ? validateAttemptUsageSummary(JSON.parse(row.usage_summary)) : null;
      const measurement = (value: number | null | undefined) => ({ value: value ?? null, coverage: value == null ? 'unknown' as const : 'reported' as const,
        accounting: 'unknown' as const, normalization: 'unknown' as const, sourceRefs: [] });
      const tokens = usage ? summarizeLogTokens({ coverage: 'unknown', accounting: 'unknown', measurements: {
        input: measurement(usage.inputTokens), output: measurement(usage.outputTokens), cacheRead: measurement(usage.cacheReadTokens),
        cacheWrite: measurement(usage.cacheWriteTokens), reasoning: measurement(null), providerTotal: measurement(null),
      } }) : null;
      return { attemptId, ...(!historical && typeof row.session_id === 'string' ? { sessionId: row.session_id } : {}),
        ...(typeof row.status === 'string' ? { status: row.status } : {}),
        ...(typeof row.execution_stage === 'string' ? { stage: row.execution_stage } : {}),
        ...(typeof row.error_kind === 'string' ? { errorCode: row.error_kind } : {}),
        ...(typeof row.duration_ms === 'number' ? { durationMs: row.duration_ms } : {}), ...(tokens ? { tokens } : {}) };
    } catch { return { attemptId }; }
  }
  const tableExists = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  function attemptById(projectId: string, attemptId: string): AttemptOwner | undefined {
    return db.prepare('SELECT id,project_id,feature_id,run_id,task_id,session_id FROM attempts WHERE id=? AND project_id=?')
      .get(attemptId, projectId) as AttemptOwner | undefined;
  }
  function gitById(projectId: string, operationId: string): GitFact | undefined {
    if (!tableExists('git_operations')) return undefined;
    const columns = new Set((db.prepare('PRAGMA table_info(git_operations)').all() as { name: string }[]).map(c => c.name));
    const optional = ['status', 'actual_commit', 'duration_ms', 'reason_code', 'receipt', 'execution_version'].map(c => columns.has(c) ? c : `NULL AS ${c}`).join(',');
    return db.prepare(`SELECT id,project_id,feature_id,run_id,attempt_id,revision,operation_type,${optional}
      FROM git_operations WHERE id=? AND project_id=?`).get(operationId, projectId) as GitFact | undefined;
  }
  function verificationById(projectId: string, batchId: string): VerificationFact | undefined {
    if (!tableExists('verification_batches')) return undefined;
    return db.prepare(`SELECT id,revision,feature_id,run_id,task_id,attempt_id,status,started_at,ended_at
      FROM verification_batches WHERE id=? AND project_id=?`).get(batchId, projectId) as VerificationFact | undefined;
  }
  function observeAttemptResult(event: EventRow, owner: RunOwner) {
    if (!options.onAttemptResult || !owner.taskId || !owner.attemptId) return;
    try {
      // Immutable ownership and the committed terminal row determine result/time.
      // Generic "updated:true" events do not encode a historical result; never use their time as the end.
      const columns = new Set((db.prepare('PRAGMA table_info(attempts)').all() as { name: string }[]).map(c => c.name));
      if (!columns.has('ended_at')) { gap('progress_attempt_result_unavailable'); return; }
      const row = db.prepare('SELECT status,ended_at,run_id,task_id,feature_id FROM attempts WHERE project_id=? AND id=?')
        .get(owner.run.project_id, owner.attemptId) as { status: string; ended_at: number | null; run_id: string; task_id: string; feature_id: string } | undefined;
      if (!row || row.run_id !== owner.run.id || row.task_id !== owner.taskId || row.feature_id !== owner.run.feature_id) {
        gap('progress_identity_mismatch'); return;
      }
      if (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(row.status)) return;
      if (row.ended_at === null || !Number.isSafeInteger(row.ended_at) || row.ended_at < 0 || row.ended_at > now()) {
        gap('progress_attempt_result_unavailable'); return;
      }
      const result = options.onAttemptResult({ projectId: owner.run.project_id, featureId: owner.run.feature_id,
        runId: owner.run.id, taskId: owner.taskId, attemptId: owner.attemptId, status: row.status as RunTraceAttemptResult['status'],
        occurredAt: new Date(row.ended_at).toISOString(), source: { kind: 'state_event', streamId, eventId: event.id, sequence: event.sequence } });
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(() => gap('progress_observer_unavailable'));
    } catch { gap('progress_attempt_result_unavailable'); }
  }
  function observationFor(event: EventRow, payload: Record<string, unknown>, owner: RunOwner) {
    const git = event.aggregate_type === 'git_operation' ? gitById(owner.run.project_id, event.aggregate_id) : undefined;
    const matched = git !== undefined && git.revision === event.aggregate_revision && git.status === payload.status;
    if (event.event_type === 'git.operation.settled') {
      try {
        const receipt = git?.receipt ? JSON.parse(git.receipt) as Record<string, unknown> : null;
        if (!matched || !receipt || receipt.schemaVersion !== 1 || receipt.operationId !== git?.id || receipt.status !== payload.status
          || receipt.actualCommit !== git.actual_commit || receipt.durationMs !== git.duration_ms || receipt.reasonCode !== git.reason_code) {
          gap('progress_git_receipt_unavailable', { projectId: owner.run.project_id, eventId: event.id, sequence: event.sequence });
          return undefined;
        }
      } catch {
        gap('progress_git_receipt_unavailable', { projectId: owner.run.project_id, eventId: event.id, sequence: event.sequence });
        return undefined;
      }
    }
    return projectCommittedProgressEvent(event, matched ? { ...payload,
      ...(typeof git?.duration_ms === 'number' ? { durationMs: git.duration_ms } : {}),
      ...(typeof git?.reason_code === 'string' ? { errorCode: git.reason_code } : {}),
    } : payload, {
      projectId: owner.run.project_id, featureId: owner.run.feature_id, runId: owner.run.id, batchId: owner.run.batch_id,
      ...(owner.taskId ? { taskId: owner.taskId } : {}), ...(owner.attemptId ? { attemptId: owner.attemptId } : {}),
      ...(owner.sessionId ? { sessionId: owner.sessionId } : {}),
    }, streamId, matched ? git : git && { id: git.id, operation_type: git.operation_type, revision: git.revision });
  }
  function emit(run: RunRow, at: number, node: string, detail: string, taskId?: string, fields: LogFields = {}, observation?: RunObservationInput) {
    const projectedObservation = observation === undefined ? undefined : projectRunObservation(observation);
    if (projectedObservation && !projectedObservation.ok) gap('progress_observation_invalid');
    if (projectedObservation?.ok) {
      if (observedSources.has(projectedObservation.event.eventId)) return;
      observedSources.add(projectedObservation.event.eventId);
      if (observedSources.size > 2048) observedSources.delete(observedSources.values().next().value!);
      try {
        const result = options.onObservation?.(projectedObservation.event);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(() => gap('progress_observer_unavailable'));
      } catch { gap('progress_observer_unavailable'); }
    }
    let metadata: Readonly<Record<string, unknown>> | undefined;
    try { metadata = notificationIdentity(db, run.project_id, { featureId: run.feature_id, ...(taskId ? { taskId } : {}) }); }
    catch { gap('progress_labels_unavailable'); }
    emitSummary({ at, node, detail, identity: safe(taskId ? metadata?.taskCode ?? taskId : metadata?.featureCode ?? run.feature_id), batchId: run.batch_id,
      projectId: run.project_id, featureId: run.feature_id, runId: run.id,
      ...(typeof metadata?.phaseId === 'string' ? { phaseId: metadata.phaseId } : {}),
      ...(taskId ? { taskId } : {}), ...fields,
      ...(projectedObservation?.ok ? { observation: projectedObservation.event } : {}) });
  }
  function runFor(event: EventRow, payload: Record<string, unknown>): RunOwner | undefined {
    if (!event.project_id) return undefined;
    const projectId = event.project_id;
    const git = event.aggregate_type === 'git_operation' ? gitById(projectId, event.aggregate_id) : undefined;
    const batch = event.aggregate_type === 'verification_batch' ? verificationById(projectId, event.aggregate_id)
      : event.event_type === 'task.terminal' && typeof payload.resultRef === 'string' ? verificationById(projectId, payload.resultRef) : undefined;
    if (event.aggregate_type === 'git_operation' && !git || event.aggregate_type === 'verification_batch' && !batch) {
      gap('progress_identity_unknown'); return undefined;
    }
    const value = (key: string) => typeof payload[key] === 'string' ? payload[key] as string : undefined;
    let claimAttempt: string | undefined;
    if (event.event_type === 'task.claimed' && tableExists('task_claim_receipts')) {
      const rows = db.prepare(`SELECT id,attempt_id,receipt FROM task_claim_receipts WHERE project_id=?
        AND CASE WHEN json_valid(receipt) THEN json_extract(receipt, '$.eventId') END=? LIMIT 2`)
        .all(projectId, event.id) as { id: string; attempt_id: string; receipt: string }[];
      if (rows.length > 1) { gap('progress_identity_mismatch'); return undefined; }
      if (rows.length === 1) {
        const row = rows[0]!;
        const receipt = JSON.parse(row.receipt) as { claimKey?: string; eventId?: string; batchId?: string;
          attempt?: { id?: string; projectId?: string; runId?: string; taskId?: string; featureId?: string } };
        const actual = attemptById(projectId, row.attempt_id);
        if (!actual || receipt.claimKey !== row.id || receipt.eventId !== event.id || receipt.attempt?.id !== row.attempt_id
          || receipt.attempt.projectId !== projectId || receipt.attempt.runId !== actual.run_id
          || receipt.attempt.taskId !== actual.task_id || receipt.attempt.featureId !== actual.feature_id
          || event.aggregate_type !== 'task' || event.aggregate_id !== actual.task_id) {
          gap('progress_identity_mismatch'); return undefined;
        }
        const owner = db.prepare('SELECT batch_id FROM runs WHERE project_id=? AND id=?').get(projectId, actual.run_id) as { batch_id: string } | undefined;
        if (!owner || owner.batch_id !== receipt.batchId) { gap('progress_identity_mismatch'); return undefined; }
        claimAttempt = row.attempt_id;
      }
    }
    const resolved = resolveProgressIdentity({ projectId,
      runIds: [event.run_id, event.aggregate_type === 'run' ? event.aggregate_id : undefined, value('runId'), git?.run_id, batch?.run_id],
      attemptIds: [event.attempt_id, value('attemptId'), git?.attempt_id, batch?.attempt_id, claimAttempt],
      taskIds: [event.aggregate_type === 'task' ? event.aggregate_id : undefined, value('taskId'), batch?.task_id],
      sessionIds: [event.aggregate_type === 'session' ? event.aggregate_id : undefined, value('sessionId')],
      featureIds: [event.aggregate_type === 'feature' ? event.aggregate_id : undefined, value('featureId'), git?.feature_id, batch?.feature_id],
    }, {
      run(project, id) {
        const row = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE id=? AND project_id=?').get(id, project) as RunRow | undefined;
        return row && { id: row.id, projectId: row.project_id, featureId: row.feature_id, batchId: row.batch_id };
      },
      attempt(project, id) {
        const row = attemptById(project, id);
        return row && { id: row.id, projectId: row.project_id, featureId: row.feature_id, runId: row.run_id, taskId: row.task_id, sessionId: row.session_id };
      },
      session(project, id) {
        const row = db.prepare('SELECT id,project_id,attempt_id FROM sessions WHERE id=? AND project_id=?').get(id, project) as { id: string; project_id: string; attempt_id: string | null } | undefined;
        return row && { id: row.id, projectId: row.project_id, attemptId: row.attempt_id };
      },
      taskFeature(project, id) {
        return (db.prepare('SELECT feature_id FROM tasks WHERE id=? AND project_id=?').get(id, project) as { feature_id: string } | undefined)?.feature_id;
      },
    });
    if (!resolved.ok) { gap(resolved.code, { projectId, eventId: event.id, sequence: event.sequence }); return undefined; }
    const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE id=? AND project_id=?')
      .get(resolved.run.id, projectId) as RunRow;
    return { run, ...(resolved.taskId ? { taskId: resolved.taskId } : {}),
      ...(resolved.attemptId ? { attemptId: resolved.attemptId } : {}), ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}) };
  }
  let finalizationReceiptCursor = 0;
  function finalizationReceipts() {
    if (!tableExists('attempt_notifications')) return;
    try {
      const rows = db.prepare(`SELECT rowid,project_id,attempt_id,notification_id,request_digest,receipt FROM attempt_notifications
        WHERE rowid>? AND notification_id LIKE 'finalization-closeout-observation:%' ORDER BY rowid LIMIT 257`)
        .all(finalizationReceiptCursor) as { rowid: number; project_id: string; attempt_id: string; notification_id: string; request_digest: string; receipt: string }[];
      if (rows.length > 256) gap('progress_finalization_closeout_truncated');
      for (const row of rows.slice(0, 256)) {
        try {
          const receipt = readFinalizationCloseoutReceipt(options.session, row);
          const observation = projectFinalizationCloseoutReceipt(receipt, streamId);
          const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE project_id=? AND id=?')
            .get(row.project_id, receipt.runId) as RunRow | undefined;
          if (!run || !observation) throw Error('finalization_observation_invalid');
          emit(run, receipt.occurredAtUtcMs, 'Feature closeout result', `status=${safe(observation.status)} mode=finalization`, receipt.taskId, {}, observation);
        } catch { gap('progress_finalization_closeout_invalid'); }
        finally { finalizationReceiptCursor = row.rowid; }
      }
    } catch { unavailable('progress_finalization_closeout_unavailable'); }
  }

  let closeoutReceiptCursor = 0;
  function closeoutReceipts() {
    if (!tableExists('attempt_notifications') || !tableExists('feature_closeouts')) return;
    try {
      const rows = db.prepare(`SELECT rowid,project_id,attempt_id,notification_id,request_digest,receipt FROM attempt_notifications
        WHERE rowid>? AND notification_id LIKE 'feature-closeout-observation:%' ORDER BY rowid LIMIT 257`)
        .all(closeoutReceiptCursor) as { rowid: number; project_id: string; attempt_id: string; notification_id: string; request_digest: string; receipt: string }[];
      if (rows.length > 256) gap('progress_closeout_truncated');
      for (const row of rows.slice(0, 256)) {
        try {
          if (Buffer.byteLength(row.receipt) > 8192 || createHash('sha256').update(row.receipt).digest('hex') !== row.request_digest) throw Error('receipt_invalid');
          const receipt = JSON.parse(row.receipt) as CloseoutObservationReceipt, fact = receipt.record;
          const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE project_id=? AND id=?')
            .get(row.project_id, fact.runId) as RunRow | undefined;
          const anchor = attemptById(row.project_id, row.attempt_id);
          const ledger = db.prepare('SELECT feature_id,input_digest,revision FROM feature_closeouts WHERE project_id=? AND run_id=?')
            .get(row.project_id, fact.runId) as { feature_id: string; input_digest: string; revision: number } | undefined;
          const version = db.prepare('SELECT execution_version FROM attempts WHERE project_id=? AND id=?')
            .get(row.project_id, row.attempt_id) as { execution_version: number } | undefined;
          if (row.notification_id !== closeoutObservationId(receipt) || !run || !anchor || !ledger || !version
            || fact.projectId !== row.project_id || receipt.attemptId !== row.attempt_id
            || anchor.run_id !== run.id && !readTaskEvidenceRunIds(options.session, fact).has(anchor.run_id)
            || anchor.feature_id !== run.feature_id || fact.featureId !== run.feature_id || ledger.feature_id !== run.feature_id
            || fact.inputDigest !== ledger.input_digest || fact.revision > ledger.revision || receipt.batchId !== run.batch_id
            || receipt.taskId !== anchor.task_id || receipt.executionVersion !== version.execution_version) throw Error('identity_invalid');
          if (fact.evidenceRef) {
            const batch = verificationById(row.project_id, fact.evidenceRef);
            if (!batch || batch.run_id !== run.id || batch.feature_id !== run.feature_id) throw Error('verification_invalid');
          }
          if (receipt.gitOperationId) {
            const git = gitById(row.project_id, receipt.gitOperationId);
            if (!git || git.run_id !== run.id || git.feature_id !== run.feature_id || git.operation_type !== 'feature_final_commit') throw Error('git_invalid');
          }
          confirmCloseoutReferences(options.session, fact, receipt.gitOperationId);
          const observation = projectCloseoutReceipt(receipt, streamId);
          if (!observation) throw Error('receipt_invalid');
          emit(run, receipt.occurredAtUtcMs, 'Feature closeout result', `status=${safe(observation.status)}`, receipt.taskId, {}, observation);
        } catch { gap('progress_closeout_receipt_invalid'); }
        finally { closeoutReceiptCursor = row.rowid; }
      }
    } catch { unavailable('progress_closeout_unavailable'); }
  }

  let pushReceiptCursor = 0;
  function pushReceipts() {
    if (!tableExists('attempt_notifications') || !tableExists('git_pushes')) return;
    try {
      const rows = db.prepare(`SELECT rowid,project_id,attempt_id,notification_id,request_digest,receipt FROM attempt_notifications
        WHERE rowid>? AND notification_id LIKE 'git-push-observation:%' ORDER BY rowid LIMIT 257`)
        .all(pushReceiptCursor) as { rowid: number; project_id: string; attempt_id: string; notification_id: string; request_digest: string; receipt: string }[];
      if (rows.length > 256) gap('progress_git_push_truncated');
      for (const row of rows.slice(0, 256)) {
        try {
          if (Buffer.byteLength(row.receipt) > 8192 || createHash('sha256').update(row.receipt).digest('hex') !== row.request_digest) throw Error('receipt_invalid');
          const receipt = JSON.parse(row.receipt) as GitPushObservationReceipt, c = receipt.context;
          const git = gitById(row.project_id, receipt.operationId);
          const anchor = attemptById(row.project_id, row.attempt_id);
          const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE project_id=? AND id=?')
            .get(row.project_id, c.runId) as RunRow | undefined;
          const push = db.prepare('SELECT run_id,commit_sha,status FROM git_pushes WHERE project_id=? AND operation_id=?')
            .get(row.project_id, `${receipt.operationId}:push`) as { run_id: string; commit_sha: string; status: string } | undefined;
          const gitAttemptId = git?.attempt_id ?? readGitPushObservationIdentity(options.session, row.project_id, receipt.operationId)?.attempt_id;
          if (row.notification_id !== gitPushObservationId(receipt) || !git || !anchor || !run || !push
            || c.projectId !== row.project_id || c.attemptId !== row.attempt_id || c.runId !== git.run_id || push.run_id !== git.run_id
            || gitAttemptId !== anchor.id || anchor.run_id !== run.id || c.taskId !== anchor.task_id
            || c.executionVersion !== git.execution_version
            || anchor.feature_id !== run.feature_id || git.feature_id !== run.feature_id || c.featureId !== run.feature_id
            || c.batchId !== run.batch_id || receipt.commitSha !== git.actual_commit || receipt.commitSha !== push.commit_sha
            || !['succeeded','no_change'].includes(git.status ?? '')) throw Error('identity_invalid');
          if ((receipt.outcome === 'succeeded' || receipt.outcome === 'no_change') && push.status !== 'succeeded') throw Error('push_unconfirmed');
          // An open started receipt is conservatively pending; a completed attempt has its own durable result.
          if (receipt.phase === 'started' && db.prepare('SELECT 1 FROM attempt_notifications WHERE project_id=? AND attempt_id=? AND notification_id IN (?,?)')
            .get(row.project_id, row.attempt_id, gitPushObservationId({ ...receipt, phase: 'finished' }), gitPushObservationId({ ...receipt, phase: 'reconciled' }))) continue;
          const observation = projectGitPushReceipt(receipt, streamId);
          if (!observation) throw Error('receipt_invalid');
          emit(run, receipt.occurredAtUtcMs, 'Git push result', `status=${safe(receipt.outcome)} commit=${safe(receipt.commitSha)}`,
            anchor.task_id, {}, observation);
        } catch { gap('progress_git_push_receipt_invalid'); }
        finally { pushReceiptCursor = row.rowid; }
      }
    } catch { unavailable('progress_git_push_unavailable'); }
  }

  let verificationReceiptCursor = 0;
  let verificationReceiptHighWater: number | null = null;
  function verificationReceipts() {
    if (!tableExists('attempt_notifications') || !tableExists('verification_batches')) return;
    try {
      if (verificationReceiptHighWater === null) verificationReceiptHighWater = (db.prepare('SELECT coalesce(max(rowid),0) value FROM attempt_notifications').get() as { value: number }).value;
      const rows = db.prepare(`SELECT rowid,id,project_id,attempt_id,notification_id,request_digest,receipt FROM attempt_notifications
        WHERE rowid>? AND notification_id LIKE 'verification-observation:%' ORDER BY rowid LIMIT 257`)
        .all(verificationReceiptCursor) as { rowid: number; id: string; project_id: string; attempt_id: string; notification_id: string; request_digest: string; receipt: string }[];
      if (rows.length > 256) gap('progress_verification_truncated');
      for (const row of rows.slice(0, 256)) {
        try {
          if (Buffer.byteLength(row.receipt) > 8192 || createHash('sha256').update(row.receipt).digest('hex') !== row.request_digest) throw Error('receipt_invalid');
          const receipt = JSON.parse(row.receipt) as VerificationObservationReceipt;
          if (row.notification_id !== verificationObservationId(receipt)) throw Error('receipt_invalid');
          const c = receipt.context;
          const batch = db.prepare('SELECT * FROM verification_batches WHERE project_id=? AND id=?').get(row.project_id, receipt.batchId) as VerificationFact | undefined;
          const anchor = attemptById(row.project_id, row.attempt_id);
          const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE project_id=? AND id=?').get(row.project_id, c.runId) as RunRow | undefined;
          if (!batch || !anchor || !run || c.projectId !== row.project_id || c.attemptId !== row.attempt_id
            || batch.attempt_id !== anchor.id || batch.task_id !== anchor.task_id || c.taskId !== anchor.task_id
            || batch.run_id !== anchor.run_id || receipt.anchorRunId !== anchor.run_id
            || batch.feature_id !== run.feature_id || c.featureId !== run.feature_id || anchor.feature_id !== run.feature_id
            || batch.execution_version !== c.executionVersion || batch.revision < receipt.batchRevision
            || receipt.startedAtUtcMs !== batch.started_at || receipt.scope !== verificationScope(batch.operation ?? '')) throw Error('identity_invalid');
          const environment = JSON.parse(batch.environment_summary ?? '{}') as { verificationControlRunId?: unknown };
          if (c.runId !== (environment.verificationControlRunId ?? batch.run_id)
            || receipt.phase === 'started' && receipt.occurredAtUtcMs !== batch.started_at
            || receipt.phase === 'finished' && receipt.occurredAtUtcMs !== batch.ended_at) throw Error('identity_invalid');
          const observation = projectVerificationReceipt(receipt, streamId, row.rowid <= verificationReceiptHighWater!);
          if (observation) emit(run, receipt.occurredAtUtcMs, observation.node === 'verification.started' ? 'Verification started' : 'Verification result',
            'status=' + safe(observation.status) + ' batch=' + safe(receipt.batchId), c.taskId, {}, observation);
        } catch { gap('progress_verification_receipt_invalid'); }
        finally { verificationReceiptCursor = row.rowid; }
      }
    } catch { unavailable('progress_verification_unavailable'); }
  }

  /** Legacy rows have no cancellation or approval history; only persisted facts are read. */
  function verification(run: RunRow, taskId?: string, attemptId?: string) {
    try {
      if (!tableExists('verification_batches')) return;
      const columns = new Set((db.prepare('PRAGMA table_info(verification_batches)').all() as { name: string }[]).map(c => c.name));
      const extra = [columns.has('operation') ? 'operation' : 'NULL AS operation', columns.has('execution_version') ? 'execution_version' : 'NULL AS execution_version'].join(',');
      const batches = db.prepare('SELECT rowid AS source_rowid,id,revision,feature_id,run_id,task_id,attempt_id,status,started_at,ended_at,' + extra +
        ' FROM verification_batches WHERE project_id=? AND run_id=? AND (? IS NULL OR (task_id=? AND attempt_id=?)) ORDER BY id LIMIT 257')
        .all(run.project_id, run.id, attemptId ?? null, taskId ?? null, attemptId ?? null) as VerificationFact[];
      if (batches.length > 256) gap('progress_verification_truncated');
      for (const batch of batches.slice(0, 256)) {
        if (tableExists('attempt_notifications') && db.prepare('SELECT 1 FROM attempt_notifications WHERE project_id=? AND attempt_id=? AND notification_id IN (?,?,?) LIMIT 1')
          .get(run.project_id, batch.attempt_id, ...['started', 'finished', 'approval'].map(phase => `verification-observation:${batch.id}:${phase}`))) continue;
        const anchor = attemptById(run.project_id, batch.attempt_id);
        if (batch.feature_id !== run.feature_id || !anchor || anchor.feature_id !== run.feature_id || anchor.run_id !== batch.run_id || anchor.task_id !== batch.task_id) { gap('progress_identity_mismatch'); continue; }
        let timedOut = false;
        if (tableExists('check_results')) {
          const resultColumns = new Set((db.prepare('PRAGMA table_info(check_results)').all() as { name: string }[]).map(c => c.name));
          if (resultColumns.has('timed_out')) timedOut = Boolean(db.prepare('SELECT 1 FROM check_results WHERE project_id=? AND batch_id=? AND timed_out=1 LIMIT 1').get(run.project_id, batch.id));
        }
        const context = { projectId: run.project_id, featureId: run.feature_id, runId: run.id, batchId: run.batch_id, taskId: batch.task_id, attemptId: batch.attempt_id };
        for (const observation of projectVerificationProgress({ ...batch, timed_out: timedOut }, context, streamId,
          { historical: verificationHighWater === null || (batch.source_rowid ?? 0) <= verificationHighWater })) {
          emit(run, Date.parse(observation.occurredAt), observation.node === 'verification.started' ? 'Verification started' : 'Verification result',
            'status=' + safe(observation.status) + ' batch=' + safe(batch.id), batch.task_id, {}, observation);
        }
      }
    } catch { unavailable('progress_verification_unavailable'); }
  }
  let notificationCursor: { rowid: number; resultId: string | null } | null = null;
  function notifications() {
    try {
      if (!tableExists('notification_delivery_results') || !tableExists('notification_deliveries')) return;
      const high = db.prepare('SELECT rowid,id FROM notification_delivery_results ORDER BY rowid DESC LIMIT 1').get() as { rowid: number; id: string } | undefined;
      if (notificationCursor === null) {
        try { notificationCursor = writer.readNotificationCursor(); } catch { unavailable('progress_notification_cursor_unavailable'); }
        if (notificationCursor === null) {
          notificationCursor = { rowid: high?.rowid ?? 0, resultId: high?.id ?? null };
          gap('progress_notifications_started_at_high_water');
        }
      }
      // rowid is a scan position, not a source identity. An anchor detects rowid
      // reassignment after VACUUM/restore; bounded replay retains logical event IDs.
      if (notificationCursor.rowid > 0) {
        const anchor = db.prepare('SELECT id FROM notification_delivery_results WHERE rowid=?').get(notificationCursor.rowid) as { id: string } | undefined;
        if (anchor?.id !== notificationCursor.resultId) {
          gap('progress_notification_cursor_drift'); notificationCursor = { rowid: 0, resultId: null };
        }
      }
      const results = db.prepare(`SELECT n.rowid result_sequence,n.id result_id,n.project_id,n.delivery_id,n.attempt,n.outcome,n.occurred_at,n.receipt,n.failure_reason,
        d.status delivery_status,d.channel_id,d.claim_generation,
        e.id event_id,e.sequence event_sequence,e.event_type,e.aggregate_type,e.aggregate_id,e.run_id,e.attempt_id,e.execution_stage,e.payload
        FROM notification_delivery_results n
        LEFT JOIN notification_deliveries d ON d.id=n.delivery_id AND d.project_id=n.project_id
        LEFT JOIN state_events e ON e.id=d.event_id AND e.project_id=d.project_id
        WHERE n.rowid>? ORDER BY n.rowid LIMIT 257`).all(notificationCursor.rowid) as (NotificationFact & { receipt: string | null })[];
      if (results.length > 256) gap('progress_notifications_truncated');
      for (const result of results.slice(0, 256)) {
        try {
          if (!result.event_id) { gap('progress_identity_unknown'); continue; }
          const event: EventRow = { ...result, id: result.event_id, sequence: result.event_sequence };
          const owner = runFor(event, JSON.parse(result.payload) as Record<string, unknown>);
          if (!owner) continue;
          const observation = projectNotificationProgress({ ...result,
            event_id: result.event_id, channel_id: result.channel_id, claim_generation: result.claim_generation,
          }, {
            projectId: result.project_id, featureId: owner.run.feature_id, runId: owner.run.id, batchId: owner.run.batch_id,
            ...(owner.taskId ? { taskId: owner.taskId } : {}), ...(owner.attemptId ? { attemptId: owner.attemptId } : {}),
            ...(owner.sessionId ? { sessionId: owner.sessionId } : {}),
          }, streamId);
          if (!observation) { gap('progress_observation_invalid'); continue; }
          emit(owner.run, result.occurred_at, observation.node === 'notification.delivered' ? 'Notification delivered' : 'Notification result',
            `delivery=${safe(result.delivery_id)} attempt=${result.attempt}`, owner.taskId, {}, observation);
        } catch { unavailable('progress_notification_unavailable'); }
        finally { notificationCursor = { rowid: result.result_sequence, resultId: result.result_id }; }
      }
      try { writer.saveNotificationCursor(notificationCursor); } catch { unavailable('progress_notification_cursor_unavailable'); }
    } catch { unavailable('progress_notifications_unavailable'); }
  }
  function tick() {
    if (closed) return;
    gaps.clear(); gapSources.length = 0;
    if (db.inTransaction) { gap('progress_uncommitted_read_deferred'); return; }
    let notificationsRead = false;
    try {
      if (cursor === null) {
        try { cursor = writer.readCursor(); } catch { unavailable('progress_cursor_unavailable'); }
        if (cursor === null) {
          cursor = (db.prepare('SELECT coalesce(max(sequence),0) value FROM state_events').get() as { value: number }).value;
          gap('progress_started_at_high_water');
        }
        try { writer.saveCursor(cursor); } catch { unavailable('progress_cursor_unavailable'); }
      }
      if (verificationHighWater === null && tableExists('verification_batches')) {
        verificationHighWater = (db.prepare('SELECT coalesce(max(rowid),0) value FROM verification_batches').get() as { value: number }).value;
      }
      verificationReceipts();
      pushReceipts();
      closeoutReceipts();
      finalizationReceipts();
      const highWater = (db.prepare('SELECT coalesce(max(sequence),0) value FROM state_events').get() as { value: number }).value;
      if (cursor > highWater) { gap('progress_event_cursor_drift'); cursor = 0; }
      const columns = new Set((db.prepare('PRAGMA table_info(state_events)').all() as { name: string }[]).map(c => c.name));
      const revisionColumn = columns.has('aggregate_revision') ? 'aggregate_revision' : 'NULL AS aggregate_revision';
      const events = db.prepare(`SELECT id,sequence,${revisionColumn},project_id,event_type,aggregate_type,aggregate_id,run_id,attempt_id,
        execution_stage,payload,occurred_at FROM state_events WHERE sequence>? ORDER BY sequence LIMIT 257`).all(cursor) as EventRow[];
      if (events.length > 256) gap('progress_events_truncated');
      let previous = cursor;
      for (const event of events.slice(0, 256)) {
        if (event.sequence > previous + 1) gap('progress_event_sequence_gap');
        previous = event.sequence;
        try {
          if (observedSources.has(`event:${event.id}`)) continue;
          if (!event.project_id) continue;
          if (event.event_type !== 'work.session.updated' && !NODE_LABELS[event.event_type]) continue;
          const payload = JSON.parse(event.payload) as Record<string, unknown>;
          let node = NODE_LABELS[event.event_type];
          if (event.event_type === 'work.session.updated') {
            if (!['started','ended','stopped'].includes(String(payload.status))) continue;
            node = `Session ${safe(payload.status)}`;
          }
          const owner = runFor(event, payload);
          if (!owner) continue;
          const runKey = JSON.stringify([owner.run.project_id, owner.run.id]);
          if (event.event_type === 'execution.run.resumed') {
            resumeRequests.add(runKey);
            if (resumeRequests.size > 2048) resumeRequests.delete(resumeRequests.values().next().value!);
          } else if (event.event_type === 'execution.run.paused' || event.event_type === 'execution.run.cancelling'
            || event.event_type === 'execution.run.cancelled' || event.event_type === 'execution.run.ended') resumeRequests.delete(runKey);
          try {
          if (event.event_type === 'work.session.updated' && payload.status === 'started' && owner.sessionId && owner.attemptId
            && (db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).some(column => column.name === 'started_at')) {
            // A first persisted Session start is proof of Run entry only when the
            // Run's immutable first-start time matches this single Session.
            const start = db.prepare(`SELECT r.started_at, r.status,
              (SELECT count(*) FROM sessions s JOIN attempts a ON a.id=s.attempt_id AND a.project_id=s.project_id
                WHERE a.run_id=r.id AND a.project_id=r.project_id AND s.started_at=r.started_at) AS starts
              FROM runs r WHERE r.id=? AND r.project_id=?`).get(owner.run.id, owner.run.project_id) as
                { started_at: number | null; status: string; starts: number } | undefined;
            if (start?.status === 'running' && start.started_at !== null && start.started_at < event.occurred_at && resumeRequests.has(runKey)) {
              const resumed = projectRunObservation({ schemaVersion: 1, node: 'run.resumed', status: 'running',
                occurredAt: new Date(event.occurred_at).toISOString(),
                source: { kind: 'host_hook', hostInstanceId: hookHostId, sequence: ++hookSequence },
                projectId: owner.run.project_id, featureId: owner.run.feature_id, batchId: owner.run.batch_id,
                runId: owner.run.id, taskId: owner.taskId, attemptId: owner.attemptId, sessionId: owner.sessionId, nextAction: 'wait' });
              if (resumed.ok) emit(owner.run, event.occurred_at, 'Run resumed', 'status=running', owner.taskId, {}, resumed.event);
              resumeRequests.delete(runKey);
            }
            if (start?.started_at === event.occurred_at && start.starts === 1) {
              const entry = projectRunObservation({ schemaVersion: 1, node: 'run.started', status: 'running',
                confirmation: 'execution_entered', occurredAt: new Date(event.occurred_at).toISOString(),
                source: { kind: 'host_hook', hostInstanceId: hookHostId, sequence: ++hookSequence },
                projectId: owner.run.project_id, featureId: owner.run.feature_id, batchId: owner.run.batch_id,
                runId: owner.run.id, taskId: owner.taskId, attemptId: owner.attemptId, sessionId: owner.sessionId, nextAction: 'wait' });
              if (entry.ok) emit(owner.run, event.occurred_at, 'Run started', 'status=running', owner.taskId, {}, entry.event);
            }
          }
          } catch { gap('progress_run_entry_unavailable'); }
          if (owner.taskId && owner.attemptId && (event.event_type === 'task.terminal' || event.event_type === 'task.attempt.updated')) {
            observeAttemptResult(event, owner);
            verification(owner.run,owner.taskId,owner.attemptId);
          }
          emit(owner.run, event.occurred_at, node!, `event=${event.sequence}`
            + (event.execution_stage ? ` stage=${safe(event.execution_stage)}` : '')
            + ['status','reason','resultCategory','outcome'].filter(key => typeof payload[key] === 'string')
              .map(key => ` ${key}=${safe(payload[key])}`).join(''), owner.taskId,
            { sequence: event.sequence, ...(owner.attemptId ? event.aggregate_type === 'git_operation' ? { attemptId: owner.attemptId } : attemptFields(event.project_id, owner.attemptId, true) : {}),
              ...(owner.sessionId ? { sessionId: owner.sessionId } : {}),
              ...(event.execution_stage ? { stage: event.execution_stage } : {}),
              ...(typeof payload.status === 'string' ? { status: payload.status } : {}),
              ...(typeof payload.errorCode === 'string' ? { errorCode: payload.errorCode } : {}) }, observationFor(event, payload, owner));
          if (event.event_type === 'task.attempt.updated' && payload.fallback && typeof payload.fallback === 'object') {
            const fallback = payload.fallback as Record<string, unknown>;
            emit(owner.run,event.occurred_at,'Model fallback',`event=${event.sequence} category=${safe(fallback.category)}`
              + ` model=${safe(fallback.provider)}/${safe(fallback.model)}`,owner.taskId,
              { sequence: event.sequence, ...(event.attempt_id ? { attemptId: event.attempt_id } : {}),
                ...(typeof fallback.provider === 'string' ? { provider: fallback.provider } : {}),
                ...(typeof fallback.model === 'string' ? { model: fallback.model } : {}) });
          }
        } catch { unavailable('progress_event_unavailable'); }
        finally {
          observedSources.add(`event:${event.id}`);
          if (observedSources.size > 2048) observedSources.delete(observedSources.values().next().value!);
        }
      }
      if (events.length) { const next = events[Math.min(events.length, 256) - 1]!.sequence; try { writer.saveCursor(next); } catch { unavailable('progress_cursor_unavailable'); } cursor = next; }
      notificationsRead = true;
      notifications();
      const at = now();
      // This is a snapshot of committed Run state, not an inference from a quiet Session.
      const pausedRuns = db.prepare(`SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE status='paused' ORDER BY project_id,id LIMIT 257`).all() as RunRow[];
      if (pausedRuns.length > 256) gap('progress_paused_truncated');
      const pausedKeys = new Set<string>();
      for (const run of pausedRuns.slice(0, 256)) {
        const key = JSON.stringify([run.project_id, run.id]), state = `${run.status}/${run.reason}`;
        pausedKeys.add(key);
        resumeRequests.delete(key);
        if (observedRunStates.get(key) === state) continue;
        observedRunStates.set(key, state);
        const nextAction = run.reason === 'approval' || run.reason?.startsWith('approval_') ? 'review_approval'
          : ['verification_not_assembled', 'task_check_policy_missing', 'verification_plan_unavailable', 'feature_check_policy_invalid', 'feature_check_scope_missing'].includes(run.reason ?? '') ? 'review_configuration'
          : run.reason === 'user_pause' ? 'request_resume'
          : run.reason?.includes('budget') || run.reason?.includes('exhausted') ? 'review_budget' : 'inspect_failure';
        const observation = projectRunObservation({ schemaVersion: 1, node: 'run.paused', status: 'paused',
          occurredAt: new Date(at).toISOString(), source: { kind: 'host_hook', hostInstanceId: hookHostId, sequence: ++hookSequence },
          projectId: run.project_id, featureId: run.feature_id, runId: run.id, batchId: run.batch_id, nextAction });
        if (observation.ok) emit(run, at, 'Run paused', `reason=${safe(run.reason)}`, undefined, {}, observation.event);
      }
      for (const key of observedRunStates.keys()) if (!pausedKeys.has(key)) observedRunStates.delete(key);
      // Resume can enter execution without starting a Work Session (for example,
      // finalization). A committed running state after the admitted resume is the
      // authority; queue admission and a quiet Session are not.
      for (const key of resumeRequests) {
        const [projectId, runId] = JSON.parse(key) as [string, string];
        const run = db.prepare(`SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE project_id=? AND id=?`).get(projectId, runId) as RunRow | undefined;
        if (run?.status !== 'running') continue;
        const observation = projectRunObservation({ schemaVersion: 1, node: 'run.resumed', status: 'running',
          occurredAt: new Date(at).toISOString(), source: { kind: 'host_hook', hostInstanceId: hookHostId, sequence: ++hookSequence },
          projectId: run.project_id, featureId: run.feature_id, runId: run.id, batchId: run.batch_id, nextAction: 'wait' });
        if (observation.ok) emit(run, at, 'Run resumed', 'status=running', undefined, {}, observation.event);
        resumeRequests.delete(key);
      }
      const waitingRuns = db.prepare(`SELECT r.id,r.project_id,r.feature_id,r.batch_id,r.status,r.reason FROM runs r
        WHERE r.status IN ('queued','running','pausing','paused','cancelling') AND NOT EXISTS (
          SELECT 1 FROM attempts a WHERE a.run_id=r.id AND a.status IN ('preparing','executing','verifying'))
        ORDER BY r.created_at,r.id LIMIT 256`).all() as RunRow[];
      for (const run of waitingRuns) {
        verification(run);
        const key = `run:${run.id}`, state = `${run.status}/${run.reason}`;
        if (states.get(key) !== state || (run.status !== 'paused' && at >= nextHeartbeat)) {
          emit(run,at,states.get(key) === state ? 'heartbeat' : 'Run state',
            `status=${safe(run.status)} reason=${safe(run.reason)} activeAttempt=none`, undefined, { status: run.status });
        }
        states.set(key,state);
      }
      const active = db.prepare(`SELECT a.id,a.project_id,a.run_id,a.task_id,a.execution_stage,
        s.status session_status,s.started_at,s.recording_watermark,
        (SELECT kind FROM session_messages WHERE session_id=s.id ORDER BY sequence DESC LIMIT 1) activity_kind,
        (SELECT recorded_at FROM session_messages WHERE session_id=s.id ORDER BY sequence DESC LIMIT 1) activity_at,
        (SELECT count(*) FROM workspace_leases WHERE owner_id=a.id AND state='held') held,
        (SELECT count(*) FROM tasks t WHERE t.feature_id=r.feature_id AND t.project_id=a.project_id AND t.kind='coding' AND t.status='passed') done,
        (SELECT count(*) FROM tasks t WHERE t.feature_id=r.feature_id AND t.project_id=a.project_id AND t.kind='coding') total
        FROM attempts a JOIN runs r ON r.id=a.run_id AND r.project_id=a.project_id
        LEFT JOIN sessions s ON s.id=a.session_id AND s.project_id=a.project_id AND s.attempt_id=a.id WHERE a.status IN ('preparing','executing','verifying')
        ORDER BY a.created_at,a.id LIMIT 256`).all() as ActiveRow[];
      const seen = new Set<string>(waitingRuns.map(run => `run:${run.id}`));
      for (const a of active) {
        const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE id=? AND project_id=?')
          .get(a.run_id, a.project_id) as RunRow;
        seen.add(a.id);
        if (a.execution_stage === 'verification' || a.execution_stage === 'commit') verification(run,a.task_id,a.id);
        const phase = `${a.execution_stage}/${a.session_status ?? 'none'}`;
        if (states.get(a.id) !== phase || at >= nextHeartbeat) {
          emit(run, at, states.get(a.id) !== phase ? 'Stage observed' : 'heartbeat',
            `stage=${safe(a.execution_stage)} session=${safe(a.session_status)} progress=${a.done}/${a.total}`
            + ` elapsedSec=${a.started_at === null ? 'unknown' : Math.max(0,Math.floor((at-a.started_at)/1000))}`
            + ` activity=${safe(a.activity_kind)} lastActivitySec=${a.activity_at === null ? 'unknown' : Math.max(0,Math.floor((at-a.activity_at)/1000))}`
            + ` heldLeases=${a.held} liveness=unprobed watermark=${a.recording_watermark ?? 'unknown'}`, a.task_id,
            { ...attemptFields(a.project_id, a.id), stage: a.execution_stage, ...(a.session_status ? { status: a.session_status } : {}),
              ...(a.started_at === null ? {} : { durationMs: Math.max(0, at - a.started_at) }) });
          states.set(a.id,phase);
        }
      }
      for (const key of states.keys()) if (!seen.has(key)) states.delete(key);
      if (at >= nextHeartbeat) nextHeartbeat = at + 30_000;
      failed = false;
    } catch {
      gap('progress_read_unavailable');
      if (!notificationsRead) notifications();
      if (!failed) { try { options.onError?.(); } catch { /* Auxiliary diagnostics cannot fail work. */ } }
      failed = true;
    }
  }
  return {
    tick,
    /** Trusted executor hook only: invoked at actual finalization entry, never by queue admission. */
    enterRun(ref: { projectId: string; runId: string }) {
      if (closed || db.inTransaction) return false;
      try {
        const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE project_id=? AND id=?')
          .get(ref.projectId, ref.runId) as RunRow | undefined;
        if (!run || !['queued', 'running'].includes(run.status)) return false;
        const at = now();
        const p = projectRunObservation({ schemaVersion: 1, node: 'run.started', status: 'running', confirmation: 'execution_entered',
          occurredAt: new Date(at).toISOString(), source: { kind: 'host_hook', hostInstanceId: hookHostId, sequence: ++hookSequence },
          projectId: run.project_id, featureId: run.feature_id, runId: run.id, batchId: run.batch_id });
        if (!p.ok) { gap('progress_observation_invalid'); return false; }
        emit(run, at, 'Run started', 'status=running', undefined, {}, p.event);
        return true;
      } catch { unavailable('progress_run_entry_unavailable'); return false; }
    },
    observe(event: import('../../ports/run-observation.js').RunObservationEvent) {
      try {
        if (!event.runId) return false;
        const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE id=?').get(event.runId) as RunRow | undefined;
        if (!run || run.project_id !== event.projectId || run.feature_id !== event.featureId) { gap('progress_identity_mismatch'); return false; }
        emit(run, Date.parse(event.occurredAt), 'Preflight completed', `status=${safe(event.status)}`, event.taskId, {}, event);
        return true;
      } catch { unavailable('progress_observation_unavailable'); return false; }
    },
    diagnostics() { return Object.freeze({ cursor, notificationCursor: notificationCursor && Object.freeze({ ...notificationCursor }), gaps: Object.freeze([...gaps]), gapSources: Object.freeze([...gapSources]) }); },
    start() { if (!closed && !timer) { tick(); timer=setInterval(tick,2000); timer.unref(); } },
    close() { if (closed) return; if (cursor !== null) tick(); closed=true; if(timer) clearInterval(timer); timer=undefined; if (output) void output.close(); },
  };
}
