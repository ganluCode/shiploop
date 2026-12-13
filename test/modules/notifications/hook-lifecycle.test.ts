import { describe, expect, it } from 'vitest';
import { decideHookLifecycle } from '../../../packages/core/src/application/hook-lifecycle.ts';

describe('structured Hook lifecycle decision', () => {
  it('suppresses automatic retry, manual approval and temporary recovery waits', () => {
    expect(decideHookLifecycle({ kind: 'run_paused', runId: 'run' }, { runStatus: 'paused', runReason: 'code_failure', retryAvailable: true }).triggerRepair).toBe(false);
    expect(decideHookLifecycle({ kind: 'task_action_required', taskId: 'task' }, { runStatus: 'paused', runReason: 'approval_required' }).reason).toBe('manual_action');
    expect(decideHookLifecycle({ kind: 'run_paused', runId: 'run' }, { runStatus: 'paused', runReason: 'verification_not_assembled' }).reason).toBe('temporary_wait');
  });

  it('creates a stable dedup key only for terminal failures', () => {
    const decision = decideHookLifecycle({ projectId: 'project', kind: 'run_ended', runId: 'run', resultCategory: 'code_failure' }, { runStatus: 'failed' });
    expect(decision).toMatchObject({ triggerRepair: true, reason: 'terminal_failure', dedupKey: 'project:run:run:code_failure' });
  });
});
