import { debugError, debugEvent } from './execution-debug.js';
import { RECOVERY_STAGES, type RecoveryBlocker, type RecoveryCoordinator, type RecoveryStage, type RecoveryWorkflowResult } from '../ports/recovery-coordinator.js';
import { StorageError } from '../ports/errors.js';

function nextActionForRecoveryCode(code: string): string {
  switch (code) {
    case 'stop_unconfirmed':
    case 'integration_stop_unconfirmed': return 'execution.stop.reconcile';
    case 'workspace_invalid':
    case 'workspace_not_ready': return 'execution.retry-final';
    case 'budget_exhausted':
    case 'budget_usage_unconfirmed': return 'execution.budget.revise';
    case 'stale_revision':
    case 'authorization_invalid': return 'feature.plan.decide';
    case 'integration_pending':
    case 'integration_reverification_required': return 'git.operation.reconcile';
    default: return 'execution.recovery.get';
  }
}

function blocker(stage: RecoveryStage, error: unknown): RecoveryBlocker {
  const facts = debugError(error);
  const code = typeof facts.reason === 'string' ? facts.reason
    : typeof facts.code === 'string' ? facts.code : 'recovery_stage_failed';
  return { code, stage, nextAction: nextActionForRecoveryCode(code), ...(Object.keys(facts).length ? { details: facts } : {}) };
}

/**
 * 统一恢复编排器：每个阶段只接收上一个阶段的结果，失败即停止并保留阶段。
 * 它不吞掉恢复器的业务状态，也不执行任何隐式清理；调用方决定如何持久化
 * blocker 和是否保留隔离资源。
 */
export function createRecoveryCoordinator(scope: Readonly<Record<string, unknown>> = {}): RecoveryCoordinator {
  return {
    async run(input) {
      let value: unknown;
      const stages: RecoveryStage[] = [];
      const operations = [input.observe, input.settle, input.revalidate, input.decide, input.execute, input.record];
      for (let index = 0; index < operations.length; index += 1) {
        const stage = RECOVERY_STAGES[index]!;
        try {
          debugEvent('recovery.coordinator', { ...scope, stage }, 'start');
          value = await operations[index]!(value as never);
          stages.push(stage);
          debugEvent('recovery.coordinator', { ...scope, stage, status: 'completed' }, 'end');
        } catch (error) {
          const failure = blocker(stage, error);
          debugEvent('recovery.coordinator', { ...scope, stage, status: 'blocked', blocker: failure }, 'error', error);
          return { status: 'blocked', blockers: [failure], stages };
        }
      }
      return { status: 'completed', value: value as never, stages };
    },
  };
}

/**
 * 将一个已有的专用恢复器接入公共阶段模型。专用恢复器仍拥有完整的
 * 身份/CAS/停止核验；这里统一它的阶段事件和失败出口，不改变 false 的
 * “当前恢复器不适用，继续尝试下一个恢复器”语义。
 */
export async function coordinateRecoveryOperation(
  scope: Readonly<Record<string, unknown>>,
  operation: () => Promise<boolean>,
): Promise<boolean> {
  const result = await createRecoveryCoordinator(scope).run<boolean | undefined>({
    observe: () => undefined,
    settle: value => value,
    revalidate: value => value,
    decide: value => value,
    execute: operation,
    record: value => value,
  });
  if (result.status === 'blocked') {
    const first = result.blockers[0]!;
    throw new StorageError('conflict', 'execution.resume', first.code, {
      details: { reason: first.code, recoveryStage: first.stage, nextAction: first.nextAction, ...(first.details ?? {}) },
    });
  }
  return result.value === true;
}
