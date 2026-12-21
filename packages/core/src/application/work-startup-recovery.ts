import { observeWithin } from './execution-supervision.js';
import { debugEvent } from './execution-debug.js';
import type { PlanningStartupRecoveryResult } from '../ports/planning-recovery.js';
import type { WorkStartupRecoveryEvidence, WorkStartupRecoveryOptions, WorkStartupRecoveryState, WorkStartupRecoveryTarget } from '../ports/work-startup-recovery.js';

/** Conservative restart: no takeover, success settlement, workspace release or Runtime start. */
export function createWorkStartupRecovery(options: WorkStartupRecoveryOptions) {
  let state: WorkStartupRecoveryState = { status: 'idle', reason: null };
  let recovery: Promise<WorkStartupRecoveryState> | null = null;
  let chained: Promise<unknown> = Promise.resolve();
  const now = options.nowUtcMs ?? Date.now;
  return {
    state: () => state,
    blocked: () => state.status !== 'idle' && state.status !== 'complete',
    enter() { if (state.status === 'idle') state = { status: 'recovering', reason: 'startup_recovery' }; },
    async recoverFailedVerification(input: { projectId: string; targetKind: 'run' | 'batch' | 'feature';
      targetId: string }): Promise<{ settled: boolean }> {
      if (options.isolatedRestore === true || options.reconcile === undefined) return { settled: false };
      const targets = options.store.fenceFailedVerificationTargets?.(input.projectId, input.targetKind, input.targetId) ?? [];
      let settled = input.targetKind === 'run'
        && (options.store.settleFailedVerificationDispatch?.(input.projectId, input.targetId) ?? false);
      for (const target of targets) {
        const previous = options.store.readObservation(target);
        const gaps = [...new Set([...target.gaps, ...(previous?.gaps ?? [])])]
          .filter(gap => gap !== 'stop_unconfirmed' && gap !== 'stop_failed');
        const stop = await stopAll(target, options.stoppedProcess ?? options.process);
        if (stop.reason !== null) gaps.push(stop.reason);
        const evidence: WorkStartupRecoveryEvidence = { ...target, schemaVersion: 1,
          kind: 'work-startup-recovery', stopConfirmed: stop.confirmed, workspaceReconciled: false,
          observedAtUtcMs: now(),
          ...(previous === null ? {} : { observationRevision: (previous.observationRevision ?? 1) + 1,
            observationKind: 'reprobe' as const, previousObservationAtUtcMs: previous.observedAtUtcMs }),
          gaps: [...new Set([...gaps, 'workspace_not_reconciled'])] };
        options.store.observed(evidence, null);
        const ref = await options.publishEvidence(target.projectId, evidence);
        options.store.observed(evidence, ref);
        const result = await options.reconcile(evidence);
        debugEvent('resume.verification.recovery', { ...input, attemptId: target.attemptId,
          status: result.status, gaps: result.gaps });
        if (result.status === 'reconciled' && !result.alreadyReconciled) settled = true;
      }
      return { settled };
    },
    recover(): Promise<WorkStartupRecoveryState> {
      if (recovery !== null) return recovery;
      state = { status: 'recovering', reason: 'startup_recovery' };
      recovery = run(options.isolatedRestore !== true);
      return recovery;
    },
    /** P07-1 / F-008：显式受信补回执后重评恢复状态；串行化避免并发重入扫描。
     * 管道幂等（已 reconcile 的现场立即短路），未解决隔离保持 blocked。 */
    retry(): Promise<WorkStartupRecoveryState> {
      const attempt = () => {
        recovery = null;
        state = { status: 'recovering', reason: 'startup_recovery' };
        recovery = run();
        return recovery;
      };
      chained = chained.then(attempt, attempt);
      return chained as Promise<WorkStartupRecoveryState>;
    },
  };
  async function stopAll(target: WorkStartupRecoveryTarget, process = options.process): Promise<{
    readonly confirmed: boolean;
    readonly reason: 'stop_failed' | 'stop_unconfirmed' | null;
  }> {
    // A stopped Runtime may have released its lease identity while verifier
    // identities remain. Reconciliation independently requires a stopped Session
    // and no live Runtime lease before accepting that case.
    if (target.processIdentity === null && target.stopEvidenceRef === undefined) {
      return { confirmed: false, reason: 'stop_unconfirmed' };
    }
    const identities = [...(target.processIdentity === null ? [] : [target.processIdentity]),
      ...(target.verificationProcesses ?? [])];
    if (identities.length === 0) return { confirmed: false, reason: 'stop_unconfirmed' };
    // A bounded census is stopped sequentially; each adapter verifies PID birth and descendants.
    let confirmed = true;
    let failed = false;
    for (const identity of identities) {
      try {
        const stop = await observeWithin(Promise.resolve().then(() => process.recoverStop?.(identity)), 5_000);
        if (stop?.confirmed !== true) confirmed = false;
      } catch { confirmed = false; failed = true; }
    }
    return { confirmed, reason: failed ? 'stop_failed' : confirmed ? null : 'stop_unconfirmed' };
  }
  async function run(recoverUnstartedPlannerStops = false): Promise<WorkStartupRecoveryState> {
    try {
      if (recoverUnstartedPlannerStops && options.isolatedRestore !== true) await options.recoverUncreatedWorkspaces?.();
      /* P05-1 / F-010：先 fence 撤销旧写入资格，再执行规划窗口恢复（受信制品
       * 核验 + 幂等补完），随后重新 fence 取得补完后的干净扫描；被补完的
       * planning Attempt 不再进入通用逐个核对（planningCompletionFinalized）。 */
      let scan = options.store.fence({ recoverUnstartedPlannerStops, ...(options.isolatedRestore ? { isolatedRestore: true } : {}) });
      if (options.isolatedRestore === true) {
        // Cross-root restore preserves historical evidence as audit only. Do not
        // signal source processes, complete planning, settle Git or release leases.
        state = { status: 'blocked', reason: 'restored_data_requires_current_facts' };
        return state;
      }
      await options.recoverAuxiliaryWriters?.();
      let planning: PlanningStartupRecoveryResult | null = null;
      if (options.planning !== undefined) {
        planning = await options.planning.recover();
        if (planning.outcomes.length > 0) scan = options.store.fence();
      }
      const pending = new Map<string, WorkStartupRecoveryEvidence>();

      const recheck = async (previous: WorkStartupRecoveryEvidence): Promise<WorkStartupRecoveryEvidence> => {
        // A durable failure is a historical fact, not a release token. On a later
        // controlled startup, recheck only the same committed process identity.
        // A stopped Session with no process identity can become safely
        // reconcilable after the first observation once the Runtime has
        // persisted its final stop/recording facts. Let the reconciler reload
        // the durable snapshot instead of treating the old observation as
        // permanently authoritative.
        if (previous.stopConfirmed) return previous;
        const gaps = previous.gaps.filter(gap => gap !== 'stop_unconfirmed' && gap !== 'stop_failed');
        let stopConfirmed = false;
        try {
          const stop = await stopAll(previous);
          stopConfirmed = stop.confirmed;
          if (stop.reason !== null) gaps.push(stop.reason);
        } catch { gaps.push('stop_failed'); }
        return {
          ...previous,
          stopConfirmed,
          observedAtUtcMs: now(),
          observationRevision: (previous.observationRevision ?? 1) + 1,
          observationKind: 'reprobe',
          previousObservationAtUtcMs: previous.observedAtUtcMs,
          gaps: [...new Set(gaps)],
        };
      };

      const persistObservation = async (projectId: string, previous: WorkStartupRecoveryEvidence | null,
        evidence: WorkStartupRecoveryEvidence): Promise<WorkStartupRecoveryEvidence> => {
        debugEvent('startup.observation', { ...evidence, projectId, gate: 'resume' });
        const changed = previous === null || evidence.observationRevision !== previous.observationRevision;
        if (changed) options.store.observed(evidence, null);
        const evidenceRef = await options.publishEvidence(projectId, evidence);
        options.store.observed(evidence, evidenceRef);
        return evidence;
      };

      for (const target of scan.targets) {
        debugEvent('startup.target', target);
        if (options.store.planningCompletionFinalized?.(target.attemptId) === true) continue;
        const previous = options.store.readObservation(target);
        let evidence = previous;
        if (evidence === null) {
          const gaps = [...target.gaps];
          let stopConfirmed = false;
          if (target.processIdentity !== null && gaps.length === 0) {
            try {
              const stop = await stopAll(target);
              stopConfirmed = stop.confirmed;
              if (stop.reason !== null) gaps.push(stop.reason);
            } catch { gaps.push('stop_failed'); }
          } else if (target.processIdentity === null) gaps.push('process_identity_missing');
          evidence = { ...target, schemaVersion: 1, kind: 'work-startup-recovery',
            stopConfirmed, observedAtUtcMs: now(), workspaceReconciled: false,
            gaps: [...new Set([...gaps, 'workspace_not_reconciled'])] } satisfies WorkStartupRecoveryEvidence;
        } else {
          evidence = await recheck(evidence);
        }
        pending.set(evidence.attemptId, await persistObservation(target.projectId, previous, evidence));
      }
      for (const previous of scan.reconcilable) {
        if (options.store.planningCompletionFinalized?.(previous.attemptId) === true) continue;
        const evidence = await recheck(previous);
        pending.set(evidence.attemptId, await persistObservation(previous.projectId, previous, evidence));
      }

      let reconciled = scan.dispatchBlocked !== true;
      for (const evidence of pending.values()) {
        if (options.reconcile === undefined) { reconciled = false; continue; }
        const result = await options.reconcile(evidence);
        debugEvent('startup.reconciliation.result', {
          projectId: evidence.projectId,
          runId: evidence.runId,
          attemptId: evidence.attemptId,
          status: result.status,
          gaps: result.gaps,
          alreadyReconciled: result.alreadyReconciled,
          gate: 'resume',
        });
        if (result.status !== 'reconciled') reconciled = false;
      }
      if (planning !== null && planning.status === 'blocked') {
        state = { status: 'blocked', reason: 'planning_recovery_required' };
      } else state = scan.limited ? { status: 'blocked', reason: 'scan_limit' }
        : options.reconcile === undefined
          ? (scan.retained || scan.dispatchBlocked ? { status: 'blocked', reason: 'workspace_reconciliation_required' }
            : { status: 'complete', reason: null })
          : (reconciled ? { status: 'complete', reason: null }
            : { status: 'blocked', reason: 'workspace_reconciliation_required' });
    } catch (error) {
      state = { status: 'blocked', reason: 'recovery_failed' };
      debugEvent('startup.recovery.failure', { gate: 'resume' }, 'error', error);
      // If SQLite itself cannot accept evidence, propagate and refuse Host startup.
      options.store.failed();
    }
    return state;
  }
}
