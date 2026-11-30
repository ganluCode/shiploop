import { describe, expect, it } from 'vitest';
import {
  F010_SCENARIOS,
  assertEvidenceEnvelope,
  assertObservationBoundary,
  assertRecorderFailure,
  assertResultUsageReferences,
  initialF010Report,
  type F010EvidenceEnvelope,
} from '../../../helpers/harness-f010/scenarios.ts';

const EXPECTED_IDS = ['normal-execution', 'result-usage', 'sensitive-observation', 'recorder-failure'] as const;

describe('P09-7 F-010 正常执行与观测脱敏 Phase 场景装配', () => {
  it('登记四类可独立选择的 Phase 场景，并把真实跨层执行保留为 not_run', () => {
    expect(F010_SCENARIOS.map(scenario => scenario.id)).toEqual(EXPECTED_IDS);
    expect(new Set(F010_SCENARIOS.map(scenario => scenario.group))).toEqual(
      new Set(['execution', 'evidence', 'security', 'recording']),
    );
    for (const scenario of F010_SCENARIOS) {
      expect(scenario.components).toEqual(expect.arrayContaining([
        'Core authorization', 'HostClient', 'SQLite', 'Harness Adapter', 'Recorder',
      ]));
      expect(scenario.fixtures).toEqual(expect.arrayContaining([
        'temporary dataRoot', 'temporary Git repository', 'scripted Runner',
      ]));
      expect(scenario.phaseStatus).toBe('not_run');
      expect(initialF010Report(scenario.id)).toMatchObject({
        scenario: scenario.id,
        status: 'not_run',
        evidence: [],
        cleanup: 'not_run',
      });
    }
  });

  it('要求正常场景同时声明身份、状态、哈希、水位、预算和 Git 事实', () => {
    const scenario = F010_SCENARIOS.find(item => item.id === 'normal-execution')!;
    expect(scenario.requiredFacts).toEqual(expect.arrayContaining([
      'session-attempt-identity', 'state-events', 'artifact-sha256', 'recording-watermark',
      'runtime-start-budget', 'core-verification-pending', 'git-head-refs-index-clean',
      'fixture-file-diff',
    ]));
    expect(scenario.phaseEntry).toContain('test/phase/p09/harness-normal-execution.test.ts');
  });

  it('将结果/用量引用限制在同一 Session/Attempt，并拒绝重复结算或跨作用域引用', () => {
    const valid = {
      sessionId: 'session-1', attemptId: 'attempt-1', projectId: 'project-1',
      resultRef: { artifactId: 'artifact-result', sha256: 'a'.repeat(64), scope: 'attempt-1' },
      usage: { eventKeys: ['usage-1'], inputTokens: 4, outputTokens: 6, counted: true },
      events: [{ eventKey: 'message-1', sequence: 1 }, { eventKey: 'usage-1', sequence: 2 }],
    } as const;
    expect(() => assertResultUsageReferences(valid)).not.toThrow();
    expect(() => assertResultUsageReferences({ ...valid, resultRef: { ...valid.resultRef, scope: 'other-attempt' } })).toThrow('result_scope_mismatch');
    expect(() => assertResultUsageReferences({ ...valid, usage: { ...valid.usage, eventKeys: ['usage-1', 'usage-1'] } })).toThrow('usage_double_accounted');
    expect(() => assertResultUsageReferences({ ...valid, events: [{ eventKey: 'message-1', sequence: 1 }, { eventKey: 'message-1', sequence: 2 }] })).toThrow('event_double_recorded');
  });

  it('只允许获准正文制品含秘密，普通日志和节点事件必须是摘要或引用', () => {
    const valid: F010EvidenceEnvelope = {
      scenario: 'sensitive-observation', status: 'not_run', phaseStatus: 'not_run',
      bodyArtifacts: [{ artifactId: 'artifact-prompt', scope: 'attempt-1', containsSensitiveBody: true }],
      observations: [
        { surface: 'ordinary-log', representation: 'summary', text: 'prompt_sha256:abc123' },
        { surface: 'node-event', representation: 'reference', text: 'artifact:artifact-prompt' },
        { surface: 'authorized-body-artifact', representation: 'body', text: 'SECRET_PROMPT_MARKER' },
      ],
    };
    expect(() => assertObservationBoundary(valid, ['SECRET_PROMPT_MARKER'])).not.toThrow();
    expect(() => assertObservationBoundary({ ...valid, observations: valid.observations.map(row =>
      row.surface === 'ordinary-log' ? { ...row, text: 'SECRET_PROMPT_MARKER' } : row) }, ['SECRET_PROMPT_MARKER']))
      .toThrow('sensitive_observation_leaked');
    expect(() => assertObservationBoundary({ ...valid, observations: valid.observations.map(row =>
      row.surface === 'node-event' ? { ...row, representation: 'body' as const } : row) }, ['SECRET_PROMPT_MARKER']))
      .toThrow('node_event_body');
  });

  it('区分普通日志失败和 required Recorder 失败，保留业务事实且阻断后继', () => {
    expect(() => assertRecorderFailure({
      businessFact: 'runtime_completed', logging: 'failed', requiredRecorder: 'succeeded',
      downstream: 'continued', usageCount: 1, eventCount: 2,
    })).not.toThrow();
    expect(() => assertRecorderFailure({
      businessFact: 'runtime_completed', logging: 'failed', requiredRecorder: 'failed',
      downstream: 'continued', usageCount: 1, eventCount: 2,
    })).toThrow('required_recorder_did_not_block');
    expect(() => assertRecorderFailure({
      businessFact: 'runtime_completed', logging: 'failed', requiredRecorder: 'succeeded',
      downstream: 'continued', usageCount: 2, eventCount: 2,
    })).toThrow('usage_replayed');
  });
});
