export interface ProgressRunIdentity { id: string; projectId: string; featureId: string; batchId: string }
export interface ProgressAttemptIdentity { id: string; projectId: string; featureId?: string; runId: string; taskId: string; sessionId: string | null }
export interface ProgressSessionIdentity { id: string; projectId: string; attemptId: string | null }
export interface ProgressIdentityReader {
  run(projectId: string, id: string): ProgressRunIdentity | undefined;
  attempt(projectId: string, id: string): ProgressAttemptIdentity | undefined;
  session(projectId: string, id: string): ProgressSessionIdentity | undefined;
  taskFeature(projectId: string, id: string): string | undefined;
}
export interface ProgressIdentityRefs {
  projectId: string;
  runIds?: readonly (string | null | undefined)[];
  attemptIds?: readonly (string | null | undefined)[];
  sessionIds?: readonly (string | null | undefined)[];
  taskIds?: readonly (string | null | undefined)[];
  featureIds?: readonly (string | null | undefined)[];
}
export type ProgressIdentity = { ok: true; run: ProgressRunIdentity; taskId?: string; attemptId?: string; sessionId?: string }
  | { ok: false; code: 'progress_identity_unknown' | 'progress_identity_mismatch' | 'progress_identity_unavailable' };

/** Only exact immutable relations may add identity. There is deliberately no latest/list API. */
export function resolveProgressIdentity(refs: ProgressIdentityRefs, reader: ProgressIdentityReader): ProgressIdentity {
  try {
    const unique = (values: readonly (string | null | undefined)[] = []): string | undefined => {
      if (values.length > 16) throw Error('mismatch');
      const ids = [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))];
      if (ids.length > 1) throw Error('mismatch');
      return ids[0];
    };
    let runId = unique(refs.runIds), attemptId = unique(refs.attemptIds);
    let taskId = unique(refs.taskIds), sessionId = unique(refs.sessionIds);
    let featureId = unique(refs.featureIds);
    if (sessionId) {
      const session = reader.session(refs.projectId, sessionId);
      if (!session || session.attemptId === null) return { ok: false, code: 'progress_identity_unknown' };
      if (session.projectId !== refs.projectId || session.id !== sessionId) throw Error('mismatch');
      attemptId = unique([attemptId, session.attemptId]);
    }
    if (attemptId) {
      const attempt = reader.attempt(refs.projectId, attemptId);
      if (!attempt) return { ok: false, code: 'progress_identity_unknown' };
      if (attempt.projectId !== refs.projectId || attempt.id !== attemptId) throw Error('mismatch');
      runId = unique([runId, attempt.runId]);
      taskId = unique([taskId, attempt.taskId]);
      featureId = unique([featureId, attempt.featureId]);
      // The immutable sessions.attempt_id proves historical ownership. The
      // Attempt session pointer can advance; never use it to replace or reject history.
    }
    if (!runId) return { ok: false, code: 'progress_identity_unknown' };
    const run = reader.run(refs.projectId, runId);
    if (!run) return { ok: false, code: 'progress_identity_unknown' };
    if (run.projectId !== refs.projectId || run.id !== runId || featureId && featureId !== run.featureId) throw Error('mismatch');
    if (taskId) {
      const taskFeature = reader.taskFeature(refs.projectId, taskId);
      if (!taskFeature) return { ok: false, code: 'progress_identity_unknown' };
      if (taskFeature !== run.featureId) throw Error('mismatch');
    }
    return { ok: true, run: Object.freeze({ ...run }), ...(taskId ? { taskId } : {}),
      ...(attemptId ? { attemptId } : {}), ...(sessionId ? { sessionId } : {}) };
  } catch (error) {
    return { ok: false, code: error instanceof Error && error.message === 'mismatch'
      ? 'progress_identity_mismatch' : 'progress_identity_unavailable' };
  }
}
