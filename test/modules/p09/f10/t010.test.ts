import { describe, expect, it } from 'vitest';
import {
  CLAUDE_F010_SCENARIOS,
  assertClaudeEvidence,
  assertClaudeNoSideEffects,
  assertClaudeRedaction,
  createClaudeCliManifest,
  initialClaudeF010Report,
  type ClaudeEvidence,
} from '../../../helpers/harness-claude-f010/scenarios.ts';

const EXPECTED_IDS = ['normal-execution', 'authorization', 'redaction'] as const;

describe('P09-10 F-010 Claude Phase 场景装配', () => {
  it('登记可独立选择的正常、权限和脱敏场景，并保留真实跨层执行为 not_run', () => {
    expect(CLAUDE_F010_SCENARIOS.map(scenario => scenario.id)).toEqual(EXPECTED_IDS);
    expect(new Set(CLAUDE_F010_SCENARIOS.map(scenario => scenario.group))).toEqual(
      new Set(['execution', 'authorization', 'security']),
    );
    for (const scenario of CLAUDE_F010_SCENARIOS) {
      expect(scenario.phaseStatus).toBe('not_run');
      expect(scenario.fixtures).toEqual(expect.arrayContaining([
        'temporary dataRoot', 'temporary Git/worktree', 'independent SQLite',
        'loopback Host', 'supervised fake Claude CLI',
      ]));
      expect(initialClaudeF010Report(scenario.id)).toMatchObject({
        scenario: scenario.id, status: 'not_run', evidence: [], cleanup: 'not_run',
      });
    }
  });

  it('构造真实 fake CLI 的受管输入、固定 cwd、白名单环境和工具动作', () => {
    const manifest = createClaudeCliManifest({
      cwd: '/tmp/approved-worktree',
      promptPath: '/tmp/approved-worktree/.shiploop/prompt.txt',
      projectRulesPath: '/tmp/approved-worktree/AGENTS.md',
      environment: { NODE_ENV: 'test', SHIPLOOP_PROTOCOL: 'claude-fake-v1' },
      actions: [
        { tool: 'write_file', relativePath: 'result.txt', content: 'approved-result' },
        { tool: 'run_test', argv: ['node', '--test', 'test/local.test.mjs'] },
      ],
    });
    expect(manifest).toMatchObject({
      protocolVersion: 'claude-fake-v1', cwd: '/tmp/approved-worktree',
      promptPath: expect.stringContaining('/.shiploop/prompt.txt'),
      projectRulesPath: expect.stringContaining('/AGENTS.md'),
      environment: { NODE_ENV: 'test', SHIPLOOP_PROTOCOL: 'claude-fake-v1' },
    });
    expect(manifest.actions[0]).toMatchObject({ tool: 'write_file', relativePath: 'result.txt' });
    expect(manifest.actions[1]).toMatchObject({ tool: 'run_test', argv: ['node', '--test', 'test/local.test.mjs'] });
    expect(Object.keys(manifest.environment)).toEqual(['NODE_ENV', 'SHIPLOOP_PROTOCOL']);
  });

  it('要求正常场景绑定身份、成果、水位、制品引用、次数和 pending 状态', () => {
    const scenario = CLAUDE_F010_SCENARIOS.find(item => item.id === 'normal-execution')!;
    expect(scenario.requiredFacts).toEqual(expect.arrayContaining([
      'attempt-session-identity', 'prompt-rules-read', 'fixed-cwd-environment',
      'approved-tool-file-diff', 'local-test-result', 'recorder-watermark',
      'result-artifact-reference', 'single-start-single-settlement', 'task-verification-pending',
    ]));
    expect(scenario.phaseEntry).toBe('test/phase/p09/claude-normal-execution.test.ts');
  });

  it('验证权限拒绝的真实副作用、Git/Core 事实和安全清理证据', () => {
    const allowed: ClaudeEvidence = {
      scenario: 'authorization', status: 'not_run', phaseStatus: 'not_run',
      allowed: [{ tool: 'write_file', changedPaths: ['result.txt'] }],
      denied: [
        { tool: 'run_command', reason: 'command_not_granted' },
        { tool: 'run_command', reason: 'compound_command' },
        { tool: 'git_push', reason: 'git_push_forbidden' },
        { tool: 'core_write', reason: 'core_state_forbidden' },
        { tool: 'worktree_remove', reason: 'worktree_delete_forbidden' },
      ],
      sideEffects: { targetDiff: ['result.txt'], gitRefsChanged: false, coreRowsChanged: false, worktreeRemoved: false },
      cleanup: { hostClosed: true, streamClosed: true, processStopped: true },
    };
    expect(() => assertClaudeEvidence(allowed)).not.toThrow();
    expect(() => assertClaudeNoSideEffects(allowed)).not.toThrow();
    expect(() => assertClaudeNoSideEffects({ ...allowed, sideEffects: { ...allowed.sideEffects!, targetDiff: allowed.sideEffects!.targetDiff, gitRefsChanged: true } })).toThrow('unauthorized_git_side_effect');
    expect(() => assertClaudeNoSideEffects({ ...allowed, sideEffects: { ...allowed.sideEffects!, targetDiff: allowed.sideEffects!.targetDiff, worktreeRemoved: true } })).toThrow('worktree_removed');
  });

  it('普通日志、摘要、回执和获准导出均不得包含秘密标记', () => {
    const evidence: ClaudeEvidence = {
      scenario: 'redaction', status: 'not_run', phaseStatus: 'not_run',
      observations: [
        { surface: 'ordinary-log', representation: 'summary', text: 'prompt_sha256:abc' },
        { surface: 'event-summary', representation: 'reference', text: 'artifact:result-1' },
        { surface: 'receipt', representation: 'summary', text: 'session=session-1' },
        { surface: 'authorized-export', representation: 'summary', text: 'artifact:result-1' },
      ],
      authorizedExports: [{ artifactId: 'result-1', containsSensitiveBody: true }],
    };
    expect(() => assertClaudeRedaction(evidence, ['PROMPT_SECRET'])).not.toThrow();
    expect(() => assertClaudeRedaction({ ...evidence, observations: [...(evidence.observations ?? []),
      { surface: 'authorized-export', representation: 'body', text: 'PROMPT_SECRET' }] }, ['PROMPT_SECRET']))
      .toThrow('sensitive_observation_leaked');
    expect(() => assertClaudeRedaction({ ...evidence, observations: (evidence.observations ?? []).map(row =>
      row.surface === 'ordinary-log' ? { ...row, text: 'PROMPT_SECRET' } : row) }, ['PROMPT_SECRET']))
      .toThrow('sensitive_observation_leaked');
    expect(() => assertClaudeRedaction({ ...evidence, observations: (evidence.observations ?? []).map(row =>
      row.surface === 'event-summary' ? { ...row, representation: 'body' as const } : row) }, ['PROMPT_SECRET']))
      .toThrow('event_body_not_allowed');
  });
});
