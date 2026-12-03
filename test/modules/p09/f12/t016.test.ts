import type { ScenarioIdentity } from '../../../helpers/harness-f012-t016/matrix.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  F016_CI_WORKFLOWS,
  F016_CONFIRMATION_TESTS,
  F016_DOC_PATH,
  F016_ENGINEERING_CHECKS,
  F016_EVIDENCE_SURFACES,
  F016_FEATURE_INDEX_PATH,
  F016_HANDOFF_PATH,
  F016_PHASE_INDEXES,
  F016_PHASE_TEST_SCOPE_PATH,
  F016_PHASE_TESTS,
  F016_REQUIREMENTS_SHA256,
  F016_REUSE_IDENTITY_FIELDS,
  F016_RUN_FLOW_DOC_PATH,
  F016_RUN_FLOW_README_PATH,
  F016_TASK_IDS,
  F016_TASK_TESTS,
  assertReusableIdentity,
} from '../../../helpers/harness-f012-t016/matrix.ts';
import { createStaticRuntimeRegistry } from '../../../../packages/core/src/ports/runtime-registry.ts';
import { createPlanningDispatchPrepareService } from '../../../../packages/core/src/application/planning-dispatch.ts';
import { createExecutionService } from '../../../../packages/core/src/application/execution-service.ts';
import { createRuntimeExecutionService } from '../../../../packages/core/src/application/runtime-execution.ts';
import { createRuntimeSettlementService } from '../../../../packages/core/src/application/runtime-settlement.ts';
import { selectFrozenTaskChecks, assembleWorkTaskVerification } from '../../../../packages/core/src/adapters/work-task-verification.ts';
import { resolveFeatureAutoFixPolicy } from '../../../../packages/core/src/application/feature-auto-fix-policy.ts';
import { createFeatureCloseoutCoordinator } from '../../../../packages/core/src/application/feature-closeout.ts';
import { createDeterministicIntegrationService } from '../../../../packages/core/src/application/deterministic-integration.ts';
import { createIntegrationExecutionPlan } from '../../../../packages/core/src/ports/integration-execution-plan.ts';
import { createExecutionStopControl } from '../../../../packages/core/src/application/execution-stop-control.ts';
import { createWorkStartupRecovery } from '../../../../packages/core/src/application/work-startup-recovery.ts';
import { createExecutionResumeService } from '../../../../packages/core/src/application/execution-resume.ts';
import { createNotificationRuntime } from '../../../../packages/core/src/application/notification-runtime.ts';
import { createNotificationProjectionService } from '../../../../packages/core/src/application/notification-projection.ts';
import { createNotificationDeliveryService } from '../../../../packages/core/src/application/notification-delivery.ts';
import { deriveSessionStartNotification } from '../../../../packages/core/src/adapters/sqlite/notification-session-start.ts';
import { productionHarnessOptions } from '../../../../packages/host/src/runtime/production-harness-options.ts';
import { createProductionHarnessFactory } from '../../../../packages/host/src/runtime/production-harness.ts';
import { startProductionPlanningBridge } from '../../../../packages/host/src/runtime/production-planning-bridge.ts';
import { createHostStopController } from '../../../../packages/host/src/runtime/host-stop.ts';
import { CODEX_RECOVERY_CAPABILITIES } from '../../../../packages/host/src/runtime/codex-capabilities.ts';
import { CLAUDE_CLI_PROFILE } from '../../../../packages/host/src/runtime/claude-cli-contract.ts';
import { createPiRuntimeDescriptor } from '../../../../packages/host/src/runtime/pi-adapter.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const readJson = <T>(path: string) => JSON.parse(read(path)) as T;
const exists = (path: string) => existsSync(resolve(root, path));
const sha256 = (path: string) => createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex');

interface TestSelection { readonly file: string; readonly all?: boolean; readonly level?: string }
interface TaskIndex {
  readonly schema_version: number;
  readonly task_id: string;
  readonly projects: readonly { readonly id: string; readonly tests: readonly TestSelection[] }[];
}
interface FeatureIndex {
  readonly schema_version: number;
  readonly kind: string;
  readonly phase: string;
  readonly feature: string;
  readonly handoff: string;
  readonly tasks: readonly { readonly task_id: string; readonly index: string }[];
}
interface PhaseIndex {
  readonly schema_version: number;
  readonly task_id: string;
  readonly phase_status: string;
  readonly projects: readonly { readonly id: string; readonly tests: readonly TestSelection[] }[];
}
interface ScenarioRow {
  readonly id: string;
  readonly feature: string;
  readonly trigger: string;
  readonly components: readonly string[];
  readonly normal: string;
  readonly failure: string;
  readonly tests: readonly string[];
  readonly fixtures: readonly string[];
  readonly evidence: readonly string[];
  readonly status: string;
  readonly reuse: {
    readonly logical_id: string;
    readonly identity_fields: readonly string[];
    readonly same_commit_and_input_required: boolean;
    readonly mismatch_action: string;
    readonly prior_evidence: null | {
      readonly sha: string; readonly node: string; readonly adapter: string;
      readonly inputDigest: string; readonly configDigest: string; readonly scenario: string; readonly runId: string;
    };
  };
}
interface HandoffIndex {
  readonly schema_version: number;
  readonly kind: string;
  readonly task_id: string;
  readonly feature: string;
  readonly requirements_sha256: string;
  readonly baseline_head: string;
  readonly status: Readonly<Record<string, string>>;
  readonly task_local: {
    readonly check_key: string;
    readonly entry: string;
    readonly status: string;
    readonly result: {
      readonly exit_code: number;
      readonly test_count: number;
      readonly node: string;
      readonly platform: string;
      readonly arch: string;
    };
  };
  readonly layers: readonly {
    readonly id: string;
    readonly status: string;
    readonly entry?: string;
    readonly tests?: readonly string[];
    readonly config_confirmation?: readonly string[];
    readonly engineering_checks?: readonly string[];
    readonly indexes?: readonly string[];
    readonly workflows?: readonly string[];
  }[];
  readonly selection_fallback: {
    readonly missing_or_invalid_list: string;
    readonly task_check_policy: string;
    readonly stage_manifest: string;
    readonly behavior: string;
  };
  readonly feature_union: { readonly index: string; readonly tests: readonly string[] };
  readonly phase_scenarios: readonly ScenarioRow[];
  readonly p09_13: {
    readonly platform: { readonly os: string; readonly version: string; readonly arch: string };
    readonly node_versions: readonly string[];
    readonly adapter_versions: Readonly<Record<string, string>>;
    readonly rows: readonly {
      readonly node: string;
      readonly runtime: string;
      readonly provider: string | null;
      readonly model: string | null;
      readonly adapter: string;
      readonly sha: string | null;
      readonly input_digest: string | null;
      readonly scenario: string;
      readonly status: string;
    }[];
    readonly live_authorization: readonly {
      readonly id: string;
      readonly authorization: string;
      readonly budget: { readonly status: string; readonly proposed: Readonly<Record<string, number>> };
      readonly status: string;
      readonly fake_results_counted: boolean;
    }[];
    readonly notes: readonly string[];
  };
  readonly evidence: readonly { readonly path: string; readonly sha256: string }[];
  readonly candidate: {
    readonly status: string;
    readonly phase_signed: boolean;
    readonly main_merged: boolean;
    readonly production_sqlite_modified: boolean;
    readonly official_metadata_modified: boolean;
    readonly retained_blocks: readonly string[];
  };
}

describe('P09-12 F-016 execution-chain documentation and layered handoff', () => {
  it('documents real three-Runtime entry points and the four distinct completion states', () => {
    const doc = read(F016_RUN_FLOW_DOC_PATH);
    const exports: readonly [string, Record<string, unknown>][] = [
      ['productionHarnessOptions', { productionHarnessOptions }],
      ['createProductionHarnessFactory', { createProductionHarnessFactory }],
      ['createStaticRuntimeRegistry', { createStaticRuntimeRegistry }],
      ['startProductionPlanningBridge', { startProductionPlanningBridge }],
      ['createPlanningDispatchPrepareService', { createPlanningDispatchPrepareService }],
      ['createExecutionService', { createExecutionService }],
      ['createRuntimeExecutionService', { createRuntimeExecutionService }],
      ['createRuntimeSettlementService', { createRuntimeSettlementService }],
      ['selectFrozenTaskChecks', { selectFrozenTaskChecks }],
      ['assembleWorkTaskVerification', { assembleWorkTaskVerification }],
      ['resolveFeatureAutoFixPolicy', { resolveFeatureAutoFixPolicy }],
      ['createFeatureCloseoutCoordinator', { createFeatureCloseoutCoordinator }],
      ['createDeterministicIntegrationService', { createDeterministicIntegrationService }],
      ['createIntegrationExecutionPlan', { createIntegrationExecutionPlan }],
      ['createExecutionStopControl', { createExecutionStopControl }],
      ['createWorkStartupRecovery', { createWorkStartupRecovery }],
      ['createExecutionResumeService', { createExecutionResumeService }],
      ['createHostStopController', { createHostStopController }],
      ['createNotificationRuntime', { createNotificationRuntime }],
      ['createNotificationProjectionService', { createNotificationProjectionService }],
      ['createNotificationDeliveryService', { createNotificationDeliveryService }],
      ['deriveSessionStartNotification', { deriveSessionStartNotification }],
    ];
    for (const [name, surface] of exports) {
      expect(surface[name], name).toBeTypeOf('function');
      expect(doc, name).toContain(name);
    }
    for (const stage of ['Planner', 'Task', 'Feature 修复', '并发集成', '停止', '恢复', '通知']) {
      expect(doc, stage).toContain(stage);
    }
    for (const state of ['Runtime completed', 'Task passed', 'Feature delivery', '人工批准']) {
      expect(doc, state).toContain(state);
    }
    for (const token of ['pi', 'codex', 'claude-cli', 'pi_agent', 'codex_cli', 'claude_code',
      'temporary dataRoot', 'no real model', 'no real Feishu']) {
      expect(doc, token).toContain(token);
    }
    expect(read(F016_RUN_FLOW_README_PATH)).toContain('harness-runtimes.md');
    expect(read(F016_RUN_FLOW_README_PATH)).toContain('Runtime completed');
    expect(read(F016_PHASE_TEST_SCOPE_PATH)).toContain(F016_DOC_PATH);
  });

  it('registers real Task/Feature/Phase indexes and keeps each verification layer selectable', () => {
    const feature = readJson<FeatureIndex>(F016_FEATURE_INDEX_PATH);
    expect(feature.schema_version).toBe(1);
    expect(feature.kind).toBe('feature');
    expect(feature.phase).toBe('P09');
    expect(feature.feature).toBe('P09-12');
    expect(feature.handoff).toBe(F016_HANDOFF_PATH);
    expect(feature.tasks.map(task => task.task_id)).toEqual(F016_TASK_IDS);
    for (const [position, task] of feature.tasks.entries()) {
      expect(exists(task.index), task.index).toBe(true);
      const index = readJson<TaskIndex>(task.index);
      expect(index.schema_version).toBe(2);
      expect(index.task_id).toBe(task.task_id);
      expect(index.projects.map(project => project.id)).toEqual(['shiploop']);
      expect(index.projects[0]!.tests).toEqual([{ file: F016_TASK_TESTS[position]!, all: true, level: 'unit' }]);
    }
    const handoff = readJson<HandoffIndex>(F016_HANDOFF_PATH);
    expect(handoff.schema_version).toBe(1);
    expect(handoff.kind).toBe('handoff');
    expect(handoff.task_id).toBe('F-016');
    expect(handoff.feature).toBe('P09-12');
    expect(handoff.requirements_sha256).toBe(F016_REQUIREMENTS_SHA256);
    expect(handoff.feature_union).toEqual({ index: F016_FEATURE_INDEX_PATH, tests: F016_TASK_TESTS });
    expect(handoff.layers.map(layer => layer.id)).toEqual(['task-local', 'feature-gate', 'phase-real-resources', 'ci-full-repo']);
    expect(handoff.layers.find(layer => layer.id === 'task-local')).toMatchObject({
      status: 'executed', entry: 'test/modules/p09/f12/t016.test.ts',
    });
    const gate = handoff.layers.find(layer => layer.id === 'feature-gate')!;
    expect(gate.status).toBe('not_run');
    expect(gate.tests).toEqual(F016_TASK_TESTS);
    expect(gate.config_confirmation).toEqual(F016_CONFIRMATION_TESTS);
    expect(gate.engineering_checks).toEqual(F016_ENGINEERING_CHECKS);
    for (const path of [...F016_TASK_TESTS, ...F016_CONFIRMATION_TESTS]) expect(exists(path), path).toBe(true);
    const scripts = readJson<{ scripts: Record<string, string> }>('package.json').scripts;
    expect(scripts.typecheck).toBe('tsc -p tsconfig.json');
    expect(scripts['check:boundaries']).toBe('node scripts/check-boundaries.ts');
    expect(scripts.build).toContain('tsc -b');
    const phase = handoff.layers.find(layer => layer.id === 'phase-real-resources')!;
    expect(phase.status).toBe('not_run');
    expect(phase.indexes).toEqual(F016_PHASE_INDEXES);
    for (const path of F016_PHASE_INDEXES) expect(exists(path), path).toBe(true);
    const ci = handoff.layers.find(layer => layer.id === 'ci-full-repo')!;
    expect(ci.status).toBe('not_run');
    expect(ci.workflows).toEqual(F016_CI_WORKFLOWS);
    for (const path of F016_CI_WORKFLOWS) expect(exists(path), path).toBe(true);
    const workflow = read(F016_CI_WORKFLOWS[1]!);
    for (const version of handoff.p09_13.node_versions) expect(workflow).toContain(version);
    expect(workflow).toContain('runs-on: macos-15');
    expect(handoff.selection_fallback).toMatchObject({
      missing_or_invalid_list: 'fail_closed_no_passed',
      task_check_policy: 'verification.fullFallback',
      stage_manifest: 'scripts/test-stages.ts',
    });
    const stages = read(handoff.selection_fallback.stage_manifest);
    expect(stages).toContain('throw new Error(\'无效测试分组清单\')');
    expect(stages).toContain('未登记文件始终进入 heavy');
    expect(read('packages/core/src/ports/task-verification-policy.ts')).toContain('fullFallback');
  });

  it('maps every F-012 to F-015 Phase-required scenario to real assets and evidence classes', () => {
    const handoff = readJson<HandoffIndex>(F016_HANDOFF_PATH);
    const reusePolicy = (handoff as unknown as { reuse_policy: {
      identity_fields: readonly string[];
      same_commit_and_input_required: boolean;
      mismatch_action: string;
      prior_feature_evidence: readonly { feature: string; scenario: string; status: string; reused: boolean }[];
    } }).reuse_policy;
    expect(reusePolicy.identity_fields).toEqual(F016_REUSE_IDENTITY_FIELDS);
    expect(reusePolicy.same_commit_and_input_required).toBe(true);
    expect(reusePolicy.mismatch_action).toBe('rerun');
    expect(reusePolicy.prior_feature_evidence).toEqual([{
      feature: 'P09-11', scenario: 'FREEZE-SESSION-A-TASK-B', status: 'not_run', reused: false,
      reason: 'prior_evidence_not_passed',
    }]);
    const scenarios = handoff.phase_scenarios;
    expect(new Set(scenarios.map(scenario => scenario.id)).size).toBe(scenarios.length);
    expect(new Set(scenarios.map(scenario => scenario.feature))).toEqual(new Set(['F-012', 'F-013', 'F-014', 'F-015']));
    const surfaces = new Set<string>();
    for (const scenario of scenarios) {
      expect(scenario.status).toBe('not_run');
      expect(scenario.trigger.length, scenario.id).toBeGreaterThan(20);
      expect(scenario.components.length, scenario.id).toBeGreaterThanOrEqual(3);
      expect(scenario.normal.length, scenario.id).toBeGreaterThan(20);
      expect(scenario.failure.length, scenario.id).toBeGreaterThan(20);
      expect(scenario.tests.length, scenario.id).toBeGreaterThan(0);
      expect(scenario.fixtures.length, scenario.id).toBeGreaterThan(0);
      for (const path of [...scenario.tests, ...scenario.fixtures]) expect(exists(path), `${scenario.id}:${path}`).toBe(true);
      expect(scenario.evidence.length, scenario.id).toBeGreaterThanOrEqual(3);
      expect(new Set(scenario.evidence).size, scenario.id).toBe(scenario.evidence.length);
      for (const surface of scenario.evidence) {
        expect(F016_EVIDENCE_SURFACES, `${scenario.id}:${surface}`).toContain(surface);
        surfaces.add(surface);
      }
      expect(scenario.reuse.identity_fields).toEqual(F016_REUSE_IDENTITY_FIELDS);
      expect(scenario.reuse.same_commit_and_input_required).toBe(true);
      expect(scenario.reuse.mismatch_action).toBe('rerun');
      expect(scenario.reuse.logical_id.length, scenario.id).toBeGreaterThan(0);
    }
    expect([...surfaces].sort()).toEqual([...F016_EVIDENCE_SURFACES].sort());
    const logicalIds = new Set(scenarios.map(scenario => scenario.reuse.logical_id));
    expect(logicalIds.size).toBe(scenarios.length);
    for (const path of F016_PHASE_INDEXES) {
      const phase = readJson<PhaseIndex>(path);
      expect(phase.schema_version).toBe(2);
      expect(phase.phase_status).toBe('not_run');
      for (const project of phase.projects) {
        expect(project.id).toBe('shiploop');
        for (const test of project.tests) {
          expect(test.level).toBe('integration');
          expect(test.all).toBe(true);
          expect(exists(test.file), `${path}:${test.file}`).toBe(true);
        }
      }
    }
    for (const feature of ['F-012', 'F-013', 'F-014', 'F-015']) {
      const registered = F016_PHASE_INDEXES.map(path => readJson<PhaseIndex>(path))
        .filter(index => index.task_id === feature).flatMap(index => index.projects[0]!.tests.map(test => test.file));
      const scenarioTests = scenarios.filter(scenario => scenario.feature === feature).flatMap(scenario => scenario.tests);
      for (const test of scenarioTests) expect(registered, `${feature}:${test}`).toContain(test);
    }
  });

  it('records the macOS and Node 22/24/26 matrix without promoting Fake or live runs', () => {
    const handoff = readJson<HandoffIndex>(F016_HANDOFF_PATH);
    const manifest = readJson<{ engines: { node: string } }>('package.json');
    const supported = manifest.engines.node.match(/\^[0-9.]+/g)?.map(value => value.slice(1)) ?? [];
    expect(supported).toEqual(['22.19.0', '24.14.1', '26.7.0']);
    expect(handoff.p09_13.platform).toEqual({ os: 'macOS', version: '26.6.2', arch: 'arm64' });
    expect(handoff.p09_13.node_versions).toEqual(supported);
    expect(handoff.p09_13.adapter_versions).toEqual({
      pi: createPiRuntimeDescriptor({
        providers: [{ providerId: 'provider', models: ['model'] }],
        permissionGrants: [],
        isolationModes: ['trusted_project'],
      }).adapterVersion,
      codex: CODEX_RECOVERY_CAPABILITIES.adapterVersion,
      'claude-cli': CLAUDE_CLI_PROFILE.adapterVersion,
    });
    expect(handoff.p09_13.rows).toHaveLength(supported.length * 3);
    for (const node of supported) {
      for (const runtime of ['pi', 'codex', 'claude-cli']) {
        const row = handoff.p09_13.rows.find(item => item.node === node && item.runtime === runtime);
        expect(row, `${node}:${runtime}`).toMatchObject({ runtime, node, adapter: handoff.p09_13.adapter_versions[runtime] });
        expect(row!.provider === null || row!.provider.length > 0).toBe(true);
        expect(row!.model === null || row!.model.length > 0).toBe(true);
        expect(row!.sha === null || /^[a-f0-9]{40}$/.test(row!.sha)).toBe(true);
        expect(row!.input_digest === null || /^[a-f0-9]{64}$/.test(row!.input_digest)).toBe(true);
        expect(['passed', 'failed', 'not_run']).toContain(row!.status);
        expect(row!.status).toBe('not_run');
      }
    }
    expect(handoff.p09_13.rows.some(row => row.status === 'passed')).toBe(false);
    expect(handoff.p09_13.live_authorization.map(item => item.id)).toEqual([
      'real-cli', 'real-model', 'real-feishu',
    ]);
    for (const live of handoff.p09_13.live_authorization) {
      expect(live.status).toBe('not_run');
      expect(live.authorization).toBe('pending');
      expect(live.budget.status).toBe('pending_owner_approval');
      expect(Object.keys(live.budget.proposed).length).toBeGreaterThan(0);
      expect(live.fake_results_counted).toBe(false);
    }
    for (const note of handoff.p09_13.notes) expect(note.length).toBeGreaterThan(10);
    expect(handoff.p09_13.notes.join(' ')).toContain('Fake');
  });

  it('keeps the candidate list unapproved and does not claim Phase acceptance', () => {
    const handoff = readJson<HandoffIndex>(F016_HANDOFF_PATH);
    const doc = read(F016_DOC_PATH);
    expect(handoff.candidate).toMatchObject({
      status: 'candidate_for_core_verification',
      phase_signed: false,
      main_merged: false,
      production_sqlite_modified: false,
      official_metadata_modified: false,
    });
    for (const block of ['phase-integration-evidence-missing', 'p09-13-matrix-not-run',
      'owner-approval-pending', 'existing-human-blocks-retained']) {
      expect(handoff.candidate.retained_blocks, block).toContain(block);
    }
    expect(doc).toContain(F016_REQUIREMENTS_SHA256);
    for (const token of ['候选', 'Phase 未签署', '未合并 main', '未修改生产 SQLite', '未修改官方元数据',
      '缺集成证据', '矩阵 not_run', '负责人批准 pending', '既有人工阻塞']) expect(doc, token).toContain(token);
    for (const claim of ['Phase 已通过', 'Phase 验收通过', 'Feature 门禁已通过', '真实 CLI 已验证',
      '真实模型调用成功', '真实飞书已发送', 'Fake 结果已计为 passed']) expect(doc).not.toContain(claim);
  });

  it('recomputes every recorded documentation/index SHA and rejects identity drift on reuse', () => {
    const handoff = readJson<HandoffIndex>(F016_HANDOFF_PATH);
    const recorded = new Set<string>();
    for (const item of handoff.evidence) {
      expect(exists(item.path), item.path).toBe(true);
      expect(item.sha256, item.path).toBe(sha256(item.path));
      expect(recorded.has(item.path), item.path).toBe(false);
      recorded.add(item.path);
    }
    for (const path of [F016_DOC_PATH, F016_RUN_FLOW_DOC_PATH, F016_FEATURE_INDEX_PATH, ...F016_PHASE_INDEXES]) {
      expect(recorded.has(path), path).toBe(true);
    }
    const expected: ScenarioIdentity = {
      sha: 'a'.repeat(40), node: 'v22.19.0', adapter: 'offline-f12-1',
      inputDigest: 'b'.repeat(64), configDigest: 'c'.repeat(64),
      scenario: 'FREEZE-SESSION-A-TASK-B', runId: 'temporary-run',
    };
    expect(() => assertReusableIdentity({ ...expected }, expected)).not.toThrow();
    for (const field of F016_REUSE_IDENTITY_FIELDS) {
      expect(() => assertReusableIdentity({ ...expected, [field]: 'changed' }, expected)).toThrow('scenario_identity_mismatch');
    }
    for (const scenario of handoff.phase_scenarios) {
      if (scenario.reuse.prior_evidence !== null) {
        expect(scenario.reuse.prior_evidence.scenario).toBe('FREEZE-SESSION-A-TASK-B');
      }
    }
  });

  it('keeps real Phase entries selectable and not executed from this Task', () => {
    for (const path of F016_PHASE_TESTS) {
      expect(exists(path), path).toBe(true);
      expect(path.startsWith('test/phase/p09/')).toBe(true);
    }
    const handoff = readJson<HandoffIndex>(F016_HANDOFF_PATH);
    expect(handoff.task_local).toMatchObject({
      check_key: 'p09-f12-t016',
      entry: 'test/modules/p09/f12/t016.test.ts',
      status: 'executed',
      result: { exit_code: 0, node: '22.19.0', platform: 'darwin', arch: 'arm64' },
    });
    expect(handoff.task_local.result.test_count).toBeGreaterThanOrEqual(6);
    for (const row of handoff.p09_13.rows) expect(row.status).not.toBe('passed');
  });
});
