import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const featureRoot = 'test/index/phases/P09/features/P09-3';
const taskIndex = `${featureRoot}/tasks/F-013.json`;
const featureIndex = `${featureRoot}/feature.json`;
const phaseIndex = `${featureRoot}/f013-phase-matrix.json`;
const deliveryDoc = 'docs/phases/p09/p09-3-t013-delivery.md';

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

type TestEntry = { file: string; all: boolean; level: 'unit' | 'integration' };
type ProjectIndex = { projects: Array<{ tests: TestEntry[] }> };

describe('F-013 OTel 分层索引、兼容矩阵和交付说明', () => {
  it('登记本 Task 局部测试和完整 Feature 局部测试合集', () => {
    const task = readJson<ProjectIndex & { schema_version: number; task_id: string }>(taskIndex);
    expect(task.schema_version).toBe(2);
    expect(task.task_id).toBe('F-013');
    expect(task.projects[0].tests).toEqual([{ file: 'test/modules/p09/f03/t013.test.ts', all: true, level: 'unit' }]);
    expect(existsSync(task.projects[0].tests[0].file)).toBe(true);

    const feature = readJson<{ schema_version: number; kind: string; phase: string; feature: string; tasks: Array<{ task_id: string; index: string }> }>(featureIndex);
    expect(feature).toMatchObject({ schema_version: 1, kind: 'feature', phase: 'P09', feature: 'P09-3' });
    expect(feature.tasks.map(taskEntry => taskEntry.task_id)).toEqual(Array.from({ length: 13 }, (_, i) => `F-${String(i + 1).padStart(3, '0')}`));
    for (const taskEntry of feature.tasks) expect(existsSync(taskEntry.index)).toBe(true);
  });

  it('登记 F-010～F-012 的真实 Phase 集成入口，并保留 not_run 状态', () => {
    const phase = readJson<{
      schema_version: number;
      feature: string;
      phase: string;
      tasks: Array<{ task_id: string; status: 'not_run'; tests: TestEntry[] }>;
    }>(phaseIndex);
    expect(phase).toMatchObject({ schema_version: 1, feature: 'P09-3', phase: 'P09' });
    expect(phase.tasks.map(task => task.task_id)).toEqual(['F-010', 'F-011', 'F-012']);
    for (const task of phase.tasks) {
      expect(task.status).toBe('not_run');
      expect(task.tests.length).toBeGreaterThan(0);
      for (const test of task.tests) {
        expect(test.level).toBe('integration');
        expect(test.all).toBe(true);
        expect(existsSync(test.file)).toBe(true);
      }
    }
  });

  it('覆盖 PRD 需求、关键失败路径和日志到恢复的调用链', () => {
    const doc = readFileSync(deliveryDoc, 'utf8');
    for (const requirement of ['FR-1', 'FR-2', 'FR-3', 'FR-4']) expect(doc).toContain(requirement);
    for (const path of ['日志契约', 'Core/Host 装配', 'Runtime', '用量', '验证', '交付', '通知', '恢复']) expect(doc).toContain(path);
    for (const failure of ['Collector 不可用', 'exporter 失败', 'Token 去重', '敏感数据扫描', '关闭失败']) expect(doc).toContain(failure);
    expect(doc).toContain('schema/迁移、锁/派发、Git/worktree 或进程停止基础行为未修改');
  });

  it('定义 macOS Node 22/24/26 矩阵，记录精确运行证据和未运行边界', () => {
    const phase = readJson<{ matrix: Array<{ node: string; npm: string; platform: string; status: string; scope: string }> }>(phaseIndex);
    expect(phase.matrix).toEqual([
      { node: '22.19.0', npm: '10.9.3', platform: 'darwin', status: 'not_run', scope: 'Feature/Phase 定向矩阵' },
      { node: '24.14.1', npm: '10.9.3', platform: 'darwin', status: 'not_run', scope: 'Feature/Phase 定向矩阵' },
      { node: '26.7.0', npm: '10.9.3', platform: 'darwin', status: 'not_run', scope: 'Feature/Phase 定向矩阵' },
    ]);
    expect(readFileSync(deliveryDoc, 'utf8')).toContain('commit: 921121d41042d54fe3b5a04dca7af3f3f85600ae');
    expect(readFileSync(deliveryDoc, 'utf8')).toContain('package-lock.json sha256: ed8306ef127bd172b4a1f9129fe450a603df8b7c1e79b6413af867a156fcf06c');
  });

  it('核验当前依赖版本和许可证，并如实标出上游 Star/维护状态不可得', () => {
    const host = readJson<{ dependencies: Record<string, string> }>('packages/host/package.json');
    expect(host.dependencies).toMatchObject({
      '@opentelemetry/api': '1.9.0',
      '@opentelemetry/exporter-trace-otlp-http': '0.208.0',
      '@opentelemetry/otlp-exporter-base': '0.208.0',
      '@opentelemetry/otlp-transformer': '0.208.0',
      '@opentelemetry/resources': '2.2.0',
      '@opentelemetry/sdk-trace-base': '2.2.0',
    });
    const doc = readFileSync(deliveryDoc, 'utf8');
    expect(doc).toContain('Apache-2.0');
    expect(doc).toContain('上游来源：https://github.com/open-telemetry/opentelemetry-js');
    expect(doc).toContain('Star 数：unavailable');
    expect(doc).toContain('维护状态：unverified');
    const lock = readJson<{ packages: Record<string, { version?: string; dependencies?: Record<string, string> }> }>('package-lock.json');
    for (const [name, version] of Object.entries(host.dependencies).filter(([name]) => name.startsWith('@opentelemetry/'))) {
      expect(lock.packages['packages/host'].dependencies?.[name]).toBe(version);
      expect(lock.packages[`node_modules/${name}`].version).toBe(version);
    }
  });

  it('登记开关、边界、身份区别、恢复缺口、Token 口径和回退策略', () => {
    const doc = readFileSync(deliveryDoc, 'utf8');
    for (const term of ['默认关闭', '显式启用', '采样', '批量', '超时', '关闭预算', '字段白名单', 'debug UUID', 'OTel traceId/spanId', 'recovery_fragment', 'overlapping', 'no-op']) {
      expect(doc).toContain(term);
    }
    expect(doc).toContain('代码交付：present');
    expect(doc).toContain('单元通过：pending');
    expect(doc).toContain('可信 Feature 门禁：not_run');
    expect(doc).toContain('Phase 实测：not_run');
  });
});
