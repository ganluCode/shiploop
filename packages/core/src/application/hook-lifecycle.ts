import { classifyNotificationLifecycle, type NotificationLifecycleClass } from '../adapters/sqlite/notification-retry.js';

/** Hook 消费的最小结构化事实；不读取业务表、不解析模型输出。 */
export interface HookLifecycleFacts {
  readonly runStatus?: string | null;
  readonly runReason?: string | null;
  readonly retryAvailable?: boolean;
  readonly stopConfirmed?: boolean | null;
  readonly workspaceReconciled?: boolean | null;
}

export interface HookLifecycleDecision {
  readonly lifecycle: NotificationLifecycleClass;
  readonly triggerRepair: boolean;
  readonly dedupKey: string | null;
  readonly reason: 'automatic_retry' | 'manual_action' | 'temporary_wait' | 'terminal_failure' | 'progress';
}

/**
 * Hook 只消费持久化后的结构化状态：自动重试、人工动作、短暂恢复等待和
 * 进度事件都不创建修复 episode；只有终态失败才允许进入修复队列。
 */
export function decideHookLifecycle(
  summary: Readonly<Record<string, unknown>>,
  facts: HookLifecycleFacts = {},
): HookLifecycleDecision {
  const lifecycle = classifyNotificationLifecycle(summary, facts);
  const runReason = facts.runReason ?? null;
  const temporary = runReason === 'verification_not_assembled'
    || runReason === 'planning_recovery'
    || runReason === 'workspace_reconciliation_required'
    || runReason === 'stop_unconfirmed';
  if (temporary) {
    return { lifecycle, triggerRepair: false, dedupKey: null, reason: 'temporary_wait' };
  }
  if (lifecycle === 'automatic_retry') {
    return { lifecycle, triggerRepair: false, dedupKey: null, reason: 'automatic_retry' };
  }
  if (lifecycle === 'manual_action') {
    return { lifecycle, triggerRepair: false, dedupKey: null, reason: 'manual_action' };
  }
  if (lifecycle !== 'terminal_failure') {
    return { lifecycle, triggerRepair: false, dedupKey: null, reason: 'progress' };
  }
  const projectId = typeof summary.projectId === 'string' ? summary.projectId : null;
  const runId = typeof summary.runId === 'string' ? summary.runId : null;
  const attemptId = typeof summary.attemptId === 'string' ? summary.attemptId : null;
  const failure = typeof summary.resultCategory === 'string' ? summary.resultCategory
    : typeof runReason === 'string' ? runReason : 'terminal_failure';
  const dedupKey = projectId && (runId || attemptId)
    ? `${projectId}:${runId ?? 'attempt'}:${attemptId ?? 'run'}:${failure}` : null;
  return { lifecycle, triggerRepair: true, dedupKey, reason: 'terminal_failure' };
}
