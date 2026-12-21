import type { CommandProcessIdentity, CommandProcessPort } from './command-process.js';
import type { PlanningStartupRecoveryResult } from './planning-recovery.js';
import type { WorkRecoveryReconciliationResult } from './work-recovery-reconciliation.js';

/** Startup evidence is Core-owned; it never grants resume or releases a workspace. */
export interface WorkStartupRecoveryTarget {
  readonly projectId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly owner: string;
  readonly hostInstanceId: string;
  readonly executionVersion: number;
  readonly executionStage: string;
  readonly processIdentity: CommandProcessIdentity | null;
  readonly verificationProcesses?: readonly CommandProcessIdentity[];
  /** Immutable stopped Runtime settlement when its process lease was already released. */
  readonly stopEvidenceRef?: string;
  readonly gaps: readonly string[];
}
export interface WorkStartupRecoveryEvidence extends WorkStartupRecoveryTarget {
  readonly schemaVersion: 1;
  readonly kind: 'work-startup-recovery';
  readonly stopConfirmed: boolean;
  readonly observedAtUtcMs: number;
  readonly workspaceReconciled: false;
  /** Monotonic observation revision; schemaVersion remains the evidence contract version. */
  readonly observationRevision?: number;
  readonly observationKind?: 'initial' | 'reprobe';
  readonly previousObservationAtUtcMs?: number | null;
}
export interface WorkStartupRecoveryStore {
  /** Only stopped failed verifiers in the explicit resume scope; never scans or fences active Runs. */
  settleFailedVerificationDispatch?(projectId: string, runId: string): boolean;
  fenceFailedVerificationTargets?(projectId: string, targetKind: 'run' | 'batch' | 'feature',
    targetId: string): readonly WorkStartupRecoveryTarget[];
  /** Short transaction: scan, quarantine and revoke old write eligibility before process I/O. */
  fence(options?: { readonly recoverUnstartedPlannerStops?: boolean; readonly isolatedRestore?: boolean }): { readonly targets: readonly WorkStartupRecoveryTarget[]; readonly limited: boolean;
    readonly retained: boolean; readonly dispatchBlocked?: boolean; readonly reconcilable: readonly WorkStartupRecoveryEvidence[] };
  /** Resume Artifact publication from the durable observation, without repeating stop I/O. */
  readObservation(target: WorkStartupRecoveryTarget): WorkStartupRecoveryEvidence | null;
  /** Persist a fresh observation for the same fenced identity; historical observations remain immutable. */
  observed(evidence: WorkStartupRecoveryEvidence, evidenceRef: string | null): void;
  failed(): void;
  /** P05-1 / F-010：该 Attempt 是否已被规划恢复补完为终态（跳过通用逐个核对）。 */
  planningCompletionFinalized?(attemptId: string): boolean;
  /** P07-1 / F-008：目标 Run/Batch/Feature 下仍持有 pending task_commit 回执的
   * 已隔离恢复现场（重启诊断后未解决的受信补回执积压）。 */
  loadRunReceiptBacklogSources?(projectId: string, targetKind: 'run' | 'batch' | 'feature',
    targetId: string): readonly WorkStartupRecoveryEvidence[];
}
export interface WorkStartupRecoveryOptions {
  /** Exclusive startup only: settle provably uncreated workspace intents before fencing. */
  readonly recoverUncreatedWorkspaces?: () => Promise<void>;
  /** Trusted auxiliary writers must stop before restored Work may be scheduled. */
  readonly recoverAuxiliaryWriters?: () => Promise<void>;
  /** A restored root must fence old identities without trusting archived stop observations. */
  readonly isolatedRestore?: boolean;
  readonly store: WorkStartupRecoveryStore;
  readonly process: Pick<CommandProcessPort, 'recoverStop'>;
  /** Online recovery observes stop without signalling a potentially live process. */
  readonly stoppedProcess?: Pick<CommandProcessPort, 'recoverStop'>;
  readonly publishEvidence: (projectId: string, evidence: WorkStartupRecoveryEvidence) => Promise<string>;
  /** P03-9 / F-006: optional Git/worktree/recording reconciliation after stopped evidence exists. */
  readonly reconcile?: (evidence: WorkStartupRecoveryEvidence) => Promise<WorkRecoveryReconciliationResult>;
  /** P05-1 / F-010：规划窗口恢复（在 fence 之后、通用逐个核对之前执行）。 */
  readonly planning?: { readonly recover: () => Promise<PlanningStartupRecoveryResult> };
  readonly nowUtcMs?: () => number;
}
export interface WorkStartupRecoveryState {
  readonly status: 'idle' | 'recovering' | 'complete' | 'blocked';
  readonly reason: 'startup_recovery' | 'workspace_reconciliation_required' | 'scan_limit' | 'recovery_failed' | 'planning_recovery_required' | 'restored_data_requires_current_facts' | null;
}
