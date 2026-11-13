import type { SqliteStorageSession } from './session.js';
import { notificationIdentity } from './notification-identity.js';
import { createProgressLogWriter } from '../fs/execution-progress-log.js';

type EventRow = { sequence: number; project_id: string | null; event_type: string; aggregate_type: string;
  aggregate_id: string; run_id: string | null; attempt_id: string | null; execution_stage: string | null;
  payload: string; occurred_at: number };
type RunRow = { id: string; project_id: string; feature_id: string; batch_id: string; status: string; reason: string | null };
type ActiveRow = { id: string; project_id: string; run_id: string; task_id: string; execution_stage: string;
  session_status: string | null; started_at: number | null; recording_watermark: number | null;
  activity_kind: string | null; activity_at: number | null; held: number; done: number; total: number };

const safe = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : 'unknown';
const NODE_LABELS: Readonly<Record<string, string>> = {
  'workspace.cleanup_evaluated': 'Workspace cleanup',
  'workspace.operation_updated': 'Workspace operation',
  'execution.run.dispatched': 'Run queued', 'execution.run.resumed': 'Run resumed',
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
}) {
  const db = options.session.database;
  const writer = createProgressLogWriter(options.dataRoot);
  const now = options.nowUtcMs ?? Date.now;
  let cursor: number | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let failed = false;
  let nextHeartbeat = 0;
  const states = new Map<string, string>();
  const verificationStates = new Map<string, string>();
  function identity(projectId: string, run: RunRow, taskId?: string) {
    const value = notificationIdentity(db, projectId, { featureId: run.feature_id, ...(taskId ? { taskId } : {}) });
    return safe(taskId ? value?.taskCode ?? taskId : value?.featureCode ?? run.feature_id);
  }
  function emit(run: RunRow, at: number, node: string, detail: string, taskId?: string) {
    const line = `${new Date(at).toISOString()} ${identity(run.project_id, run, taskId)} | ${node} | ${detail}`;
    writer.appendBatch(run.batch_id, `${line} runId=${run.id}`);
  }
  function runFor(event: EventRow, payload: Record<string, unknown>): { run: RunRow; taskId?: string } | undefined {
    let runId = event.run_id ?? (event.aggregate_type === 'run' ? event.aggregate_id : typeof payload.runId === 'string' ? payload.runId : null);
    let taskId = event.aggregate_type === 'task' ? event.aggregate_id : undefined;
    if (event.aggregate_type === 'git_operation') {
      const git = db.prepare('SELECT run_id,attempt_id FROM git_operations WHERE id=? AND project_id=?')
        .get(event.aggregate_id,event.project_id) as { run_id: string; attempt_id: string | null } | undefined;
      runId = git?.run_id ?? null;
      if (git?.attempt_id) {
        const a = db.prepare('SELECT task_id FROM attempts WHERE id=? AND project_id=?').get(git.attempt_id,event.project_id) as { task_id: string } | undefined;
        taskId = a?.task_id;
      }
    }
    if (!runId && taskId) {
      const a = db.prepare('SELECT run_id FROM attempts WHERE project_id=? AND task_id=? AND created_at<=? ORDER BY created_at DESC,id DESC LIMIT 1')
        .get(event.project_id, taskId, event.occurred_at) as { run_id: string } | undefined;
      runId = a?.run_id ?? null;
    }
    if (event.attempt_id) {
      const a = db.prepare('SELECT task_id FROM attempts WHERE id=? AND project_id=?').get(event.attempt_id, event.project_id) as { task_id: string } | undefined;
      taskId = a?.task_id;
    }
    if (!runId && event.aggregate_type === 'feature') {
      const r = db.prepare('SELECT id FROM runs WHERE project_id=? AND feature_id=? ORDER BY created_at DESC,id DESC LIMIT 1')
        .get(event.project_id, event.aggregate_id) as { id: string } | undefined;
      runId = r?.id ?? null;
    }
    const run = runId ? db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE id=? AND project_id=?')
      .get(runId, event.project_id) as RunRow | undefined : undefined;
    return run ? { run, taskId } : undefined;
  }
  function verification(run: RunRow, taskId: string) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='verification_batches'").get()) return;
    const batch = db.prepare(`SELECT v.id,v.status,v.started_at,v.ended_at,
      (SELECT count(*) FROM check_results WHERE batch_id=v.id) checks
      FROM verification_batches v WHERE v.project_id=? AND v.run_id=? AND v.task_id=?
      ORDER BY v.created_at DESC,v.id DESC LIMIT 1`).get(run.project_id,run.id,taskId) as {
        id: string; status: string; started_at: number | null; ended_at: number | null; checks: number;
      } | undefined;
    if (!batch) return;
    const prior = verificationStates.get(batch.id);
    if (!prior) emit(run,batch.started_at ?? now(),'Verification started',`batch=${safe(batch.id)}`,taskId);
    if (batch.status !== 'running' && prior !== batch.status) {
      emit(run,batch.ended_at ?? now(),'Verification result',`status=${safe(batch.status)} checksRecorded=${batch.checks}`,taskId);
    }
    verificationStates.set(batch.id,batch.status);
    if (verificationStates.size>256) verificationStates.delete(verificationStates.keys().next().value!);
  }
  function tick() {
    if (closed) return;
    try {
      if (cursor === null) {
        cursor = writer.readCursor() ?? (db.prepare('SELECT coalesce(max(sequence),0) value FROM state_events').get() as { value: number }).value;
        writer.saveCursor(cursor);
      }
      const events = db.prepare(`SELECT sequence,project_id,event_type,aggregate_type,aggregate_id,run_id,attempt_id,
        execution_stage,payload,occurred_at FROM state_events WHERE sequence>? ORDER BY sequence LIMIT 256`).all(cursor) as EventRow[];
      for (const event of events) {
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
        if (owner.taskId && (event.event_type === 'task.terminal' || event.event_type === 'task.attempt.updated')) verification(owner.run,owner.taskId);
        emit(owner.run, event.occurred_at, node!, `event=${event.sequence}`
          + (event.execution_stage ? ` stage=${safe(event.execution_stage)}` : '')
          + ['status','reason','resultCategory','outcome'].filter(key => typeof payload[key] === 'string')
            .map(key => ` ${key}=${safe(payload[key])}`).join(''), owner.taskId);
        if (event.event_type === 'task.attempt.updated' && payload.fallback && typeof payload.fallback === 'object') {
          const fallback = payload.fallback as Record<string, unknown>;
          emit(owner.run,event.occurred_at,'Model fallback',`event=${event.sequence} category=${safe(fallback.category)}`
            + ` model=${safe(fallback.provider)}/${safe(fallback.model)}`,owner.taskId);
        }
      }
      if (events.length) { const next = events.at(-1)!.sequence; writer.saveCursor(next); cursor = next; }
      const at = now();
      const waitingRuns = db.prepare(`SELECT r.id,r.project_id,r.feature_id,r.batch_id,r.status,r.reason FROM runs r
        WHERE r.status IN ('queued','running','pausing','paused','cancelling') AND NOT EXISTS (
          SELECT 1 FROM attempts a WHERE a.run_id=r.id AND a.status IN ('preparing','executing','verifying'))
        ORDER BY r.created_at,r.id LIMIT 256`).all() as RunRow[];
      for (const run of waitingRuns) {
        const key = `run:${run.id}`, state = `${run.status}/${run.reason}`;
        if (states.get(key) !== state || (run.status !== 'paused' && at >= nextHeartbeat)) {
          emit(run,at,states.get(key) === state ? 'heartbeat' : 'Run state',
            `status=${safe(run.status)} reason=${safe(run.reason)} activeAttempt=none`);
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
        LEFT JOIN sessions s ON s.id=a.session_id WHERE a.status IN ('preparing','executing','verifying')
        ORDER BY a.created_at,a.id LIMIT 256`).all() as ActiveRow[];
      const seen = new Set<string>(waitingRuns.map(run => `run:${run.id}`));
      for (const a of active) {
        const run = db.prepare('SELECT id,project_id,feature_id,batch_id,status,reason FROM runs WHERE id=? AND project_id=?')
          .get(a.run_id, a.project_id) as RunRow;
        seen.add(a.id);
        if (a.execution_stage === 'verification' || a.execution_stage === 'commit') verification(run,a.task_id);
        const phase = `${a.execution_stage}/${a.session_status ?? 'none'}`;
        if (states.get(a.id) !== phase || at >= nextHeartbeat) {
          emit(run, at, states.get(a.id) !== phase ? 'Stage observed' : 'heartbeat',
            `stage=${safe(a.execution_stage)} session=${safe(a.session_status)} progress=${a.done}/${a.total}`
            + ` elapsedSec=${a.started_at === null ? 'unknown' : Math.max(0,Math.floor((at-a.started_at)/1000))}`
            + ` activity=${safe(a.activity_kind)} lastActivitySec=${a.activity_at === null ? 'unknown' : Math.max(0,Math.floor((at-a.activity_at)/1000))}`
            + ` heldLeases=${a.held} liveness=unprobed watermark=${a.recording_watermark ?? 'unknown'}`, a.task_id);
          states.set(a.id,phase);
        }
      }
      for (const key of states.keys()) if (!seen.has(key)) states.delete(key);
      if (at >= nextHeartbeat) nextHeartbeat = at + 30_000;
      failed = false;
    } catch {
      if (!failed) { try { options.onError?.(); } catch { /* Auxiliary diagnostics cannot fail work. */ } }
      failed = true;
    }
  }
  return {
    tick,
    start() { if (!closed && !timer) { tick(); timer=setInterval(tick,2000); timer.unref(); } },
    close() { if (closed) return; if (cursor !== null) tick(); closed=true; if(timer) clearInterval(timer); timer=undefined; },
  };
}
