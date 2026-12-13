/**
 * 恢复流程的公共阶段模型。
 *
 * 该模型只描述恢复事实如何流转，不授予任何释放租约、重放 Git 或启动
 * Runtime 的权限。具体恢复器仍负责自己的身份、停止证据和 CAS 校验。
 */
export const RECOVERY_STAGES = ['observe', 'settle', 'revalidate', 'decide', 'execute', 'record'] as const;
export type RecoveryStage = typeof RECOVERY_STAGES[number];

export type RecoveryBlocker = {
  readonly code: string;
  readonly stage: RecoveryStage;
  readonly nextAction?: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

export type RecoveryStageResult<T> = {
  readonly value: T;
  readonly stage: RecoveryStage;
};

export type RecoveryWorkflowResult<T> =
  | { readonly status: 'completed'; readonly value: T; readonly stages: readonly RecoveryStage[] }
  | { readonly status: 'blocked'; readonly blockers: readonly RecoveryBlocker[]; readonly stages: readonly RecoveryStage[] };

export interface RecoveryCoordinator {
  run<T>(input: {
    readonly observe: () => Promise<T> | T;
    readonly settle: (value: T) => Promise<T> | T;
    readonly revalidate: (value: T) => Promise<T> | T;
    readonly decide: (value: T) => Promise<T> | T;
    readonly execute: (value: T) => Promise<T> | T;
    readonly record: (value: T) => Promise<T> | T;
  }): Promise<RecoveryWorkflowResult<T>>;
}
