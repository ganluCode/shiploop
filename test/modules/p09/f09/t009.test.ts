import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  assertCodexAuditBoundary,
  assertCodexEnvironment,
  assertCodexNormalEvidence,
  CODEX_PHASE_SCENARIOS,
  CODEX_PROTOCOL_SAMPLES,
} from '../../../../test/helpers/harness-codex/scenarios.ts';

const phaseIndexPath = 'test/index/phases/P09/features/P09-9/f009-phase-integration.json';

describe('P09-F009 Codex fake CLI Phase assets (protocol contract only)', () => {
  it('登记正常、安全和诊断审计三组场景，并保持真实 Phase 为 not_run', () => {
    const index = JSON.parse(readFileSync(phaseIndexPath, 'utf8')) as {
      phase_status: string;
      projects: Array<{ tests: Array<{ file: string; level: string }> }>;
    };
    expect(index.phase_status).toBe('not_run');
    expect(CODEX_PHASE_SCENARIOS.map(scenario => scenario.group)).toEqual(['normal', 'security', 'audit']);
    expect(CODEX_PHASE_SCENARIOS.every(scenario => scenario.phaseStatus === 'not_run')).toBe(true);
    const entries = index.projects.flatMap(project => project.tests.map(test => test.file));
    expect(entries).toContain('test/helpers/harness-codex/fake-cli.mjs');
    expect(entries).toContain('test/helpers/harness-codex/scenarios.ts');
    expect(entries.every(file => existsSync(file))).toBe(true);
  });

  it('提供带 stdin、工具、回复和终态用量的协议样本', () => {
    expect(CODEX_PROTOCOL_SAMPLES.map(sample => sample.type)).toEqual([
      'thread.started', 'item.started', 'item.completed', 'turn.completed',
    ]);
    expect(CODEX_PROTOCOL_SAMPLES.at(-1)?.payload).toMatchObject({ usage: { input_tokens: 3, output_tokens: 2 } });
  });

  it('验证正常结果、受控环境和脱敏审计证据的边界', () => {
    const prompt = 'approved prompt';
    assertCodexNormalEvidence({
      prompt,
      report: { cwd: '/tmp/worktree', environment: { PATH: '/usr/bin', CODEX_FAKE_MODE: 'normal' },
        promptSha256: createHash('sha256').update(prompt).digest('hex') },
      markerExists: true, resultSha256: 'a'.repeat(64), exitCode: 0, durationMs: 4,
      runtimeStarts: 1, settlements: 1, phaseStatus: 'not_run',
    });
    assertCodexEnvironment({ cwd: '/tmp/worktree', environment: { PATH: '/usr/bin', CODEX_FAKE_MODE: 'normal' }, promptSha256: 'a'.repeat(64) }, 'host-secret');
    assertCodexAuditBoundary([
      { surface: 'ordinary-log', representation: 'summary', text: 'codex event reference=fake-1 truncated=true' },
      { surface: 'record-artifact', representation: 'body', text: 'authorized-artifact prompt=approved prompt' },
    ], ['approved prompt', 'host-secret']);
  });
});
