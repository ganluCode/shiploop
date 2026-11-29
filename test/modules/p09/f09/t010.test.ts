import { describe, expect, it } from 'vitest';
import {
  CODEX_FAILURE_SCENARIOS,
  CODEX_FAILURE_GROUPS,
  createCodexFailureBarrier,
  assertCodexFailureEvidence,
} from '../../../../test/helpers/harness-codex/failure-scenarios.ts';

const phaseIndexPath = 'test/index/phases/P09/features/P09-9/f010-phase-faults.json';

describe('P09-F010 Codex fault scenario assets (protocol contract only)', () => {
  it('登记重复命令、超时取消/孤儿和原生续接三组场景，并保持 Phase 为 not_run', async () => {
    const { readFileSync } = await import('node:fs');
    const index = JSON.parse(readFileSync(phaseIndexPath, 'utf8')) as {
      task_id: string;
      phase_status: string;
      groups: Array<{ id: string; status: string; entry: string }>;
    };
    expect(index.task_id).toBe('F-010');
    expect(index.phase_status).toBe('not_run');
    expect(index.groups.map(group => group.id)).toEqual([...CODEX_FAILURE_GROUPS]);
    expect(index.groups.every(group => group.status === 'not_run')).toBe(true);
    expect(index.groups.every(group => group.entry === 'test/modules/p09/f09/t010.test.ts')).toBe(true);

    const barrier = createCodexFailureBarrier();
    const first = barrier.waitUntil('request-overlap');
    const second = barrier.waitUntil('request-overlap');
    expect(barrier.waiting('request-overlap')).toBe(2);
    barrier.signal('request-overlap');
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(barrier.waiting('request-overlap')).toBe(0);
  });

  it('为并发、停止和续接场景提供可观察参数与分离证据字段', () => {
    expect(CODEX_FAILURE_SCENARIOS.map(scenario => scenario.group)).toEqual([
      'duplicate-command', 'timeout-cancel-orphan', 'native-resume-boundary',
    ]);
    for (const scenario of CODEX_FAILURE_SCENARIOS) {
      expect(scenario.phaseStatus).toBe('not_run');
      expect(scenario.barriers.length).toBeGreaterThan(0);
      expect(scenario.requiredEvidence.length).toBeGreaterThan(0);
      expect(scenario.faults.length).toBeGreaterThan(0);
    }
    expect(CODEX_FAILURE_SCENARIOS[0]?.requiredEvidence).toEqual(expect.arrayContaining([
      'command-receipt-reused', 'process-starts=1', 'stdin-writes=1', 'file-side-effects=1', 'settlement=1',
      'same-key-different-payload-rejected',
    ]));
    expect(CODEX_FAILURE_SCENARIOS[1]?.requiredEvidence).toEqual(expect.arrayContaining([
      'result-separate-from-stop-evidence', 'resource-held-before-stop-confirmed', 'finally-cleaned',
    ]));
    expect(CODEX_FAILURE_SCENARIOS[2]?.requiredEvidence).toEqual(expect.arrayContaining([
      'launch-identity-reprobed', 'unknown-stop-retains-workspace', 'fencing-rejects-late-completed',
      'resume-source-bound',
    ]));
  });

  it('拒绝把未运行的 Phase 事实或未知停止写成成功清理', () => {
    expect(() => assertCodexFailureEvidence({
      phaseStatus: 'not_run',
      processStarts: 1,
      stdinWrites: 1,
      fileSideEffects: 1,
      settlements: 1,
      stopConfirmed: false,
      workspaceReleased: false,
      replacementAttemptStarted: false,
      lateCompletionAccepted: false,
      nativeResumeSource: 'approved-session-ref',
    })).not.toThrow();
    expect(() => assertCodexFailureEvidence({
      phaseStatus: 'not_run',
      processStarts: 1,
      stdinWrites: 1,
      fileSideEffects: 1,
      settlements: 1,
      stopConfirmed: false,
      workspaceReleased: true,
      replacementAttemptStarted: true,
      lateCompletionAccepted: true,
      nativeResumeSource: null,
    })).toThrow(/unsafe_failure_evidence/);
  });
});
