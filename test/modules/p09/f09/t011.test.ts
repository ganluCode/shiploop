import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as runtime from '../../../../packages/host/src/runtime/index.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
const readJson = <T>(file: string) => JSON.parse(read(file)) as T;
const exists = (file: string) => existsSync(resolve(root, file));

const docPath = 'docs/phases/p09/p09-9-f011-codex-adapter-handoff.md';
const handoffPath = 'test/index/phases/P09/features/P09-9/f011-handoff.json';
const featurePath = 'test/index/phases/P09/features/P09-9/feature.json';
const taskIds = Array.from({ length: 11 }, (_, index) => `F-${String(index + 1).padStart(3, '0')}`);
const taskEntries = taskIds.map(id => {
  const number = id.slice(2);
  return { task_id: id, index: `test/index/phases/P09/features/P09-9/tasks/${id}.json`,
    test: `test/modules/p09/f09/t${number}.test.ts` };
});
const phaseIndexes = [
  'test/index/phases/P09/features/P09-9/f008-phase-integration.json',
  'test/index/phases/P09/features/P09-9/f009-phase-integration.json',
  'test/index/phases/P09/features/P09-9/f010-phase-faults.json',
];

interface TaskIndex {
  schema_version: number;
  task_id: string;
  projects: Array<{ id: string; tests: Array<{ file: string; all?: boolean; cases?: string[]; level?: string }> }>;
}
interface FeatureIndex { schema_version: number; kind: string; tasks: Array<{ task_id: string; index: string }> }
interface PhaseIndex {
  schema_version: number;
  task_id: string;
  phase_status: string;
  projects?: Array<{ id: string; tests: Array<{ file: string; level?: string }> }>;
  groups?: Array<{ id: string; status: string; entry: string }>;
}
interface HandoffIndex {
  schema_version: number;
  kind: string;
  task_id: string;
  requirements_sha256: string;
  baseline_head: string;
  adapter: { runtime_id: string; contract_version: number; adapter_version: string; sdk_version: string; cli_version: string };
  status: Record<string, string>;
  verification_gaps: string[];
  task_local: Record<string, unknown> & {
    check_key: string;
    entry: string;
    status: string;
    result: { exit_code: number; test_count: number; node: string; platform: string; arch: string };
  };
  feature_union: { index: string; tests: string[] };
  phase: { indexes: string[]; groups: string[]; status: string; requires: string[] };
  p09_13: { entry: null; status: string; requires: string[] };
}

describe('P09-F011 Codex Adapter capability boundary and layered handoff', () => {
  it('记录与 Host 真实导出和版本常量一致的能力边界', () => {
    const doc = read(docPath);
    for (const name of ['createCodexAdapter', 'createCodexWorkRuntimeFactory', 'createCodexPreparation',
      'createCodexPreflight', 'CODEX_PROTOCOL_CAPABILITIES', 'CODEX_UNVERIFIED_CAPABILITIES',
      'CODEX_RECOVERY_CAPABILITIES', 'createPiWorkRuntimeFactory']) {
      expect(doc).toContain(name);
    }
    expect(runtime.createCodexAdapter).toBeTypeOf('function');
    expect(runtime.createCodexWorkRuntimeFactory).toBeTypeOf('function');
    expect(runtime.createCodexPreparation).toBeTypeOf('function');
    expect(runtime.createCodexPreflight).toBeTypeOf('function');
    expect(runtime.createPiWorkRuntimeFactory).toBeTypeOf('function');
    expect(Object.prototype.hasOwnProperty.call(runtime, 'CODEX_RUNTIME_DESCRIPTOR')).toBe(false);

    expect(runtime.CODEX_PROTOCOL_CAPABILITIES.version).toBe('0.172.0');
    expect(runtime.CODEX_PROTOCOL_CAPABILITIES.events).toBe('unverified');
    expect(runtime.CODEX_UNVERIFIED_CAPABILITIES.recovery?.checkpoint).toBe('unsupported');
    expect(runtime.CODEX_RECOVERY_CAPABILITIES).toMatchObject({
      runtimeId: 'codex', adapterVersion: '1.0.0', sdkVersion: '0.172.0',
      capabilities: {
        conversationResume: { status: 'unverified' },
        nativeHistory: { status: 'unverified' },
        nativeFork: { status: 'unverified' },
        executionRecovery: { status: 'unsupported' },
        modelSwitchOnResume: { status: 'unsupported' },
      },
    });
    expect(doc).toContain('contractVersion: 2');
    expect(doc).toContain('adapterVersion: 1.0.0');
    expect(doc).toContain('sdkVersion: 0.155.1');
  });

  it('把 F-001～F-011 的 Task 局部入口登记为真实的 unit 索引并集', () => {
    const feature = readJson<FeatureIndex>(featurePath);
    expect(feature.schema_version).toBe(1);
    expect(feature.kind).toBe('feature');
    expect(feature.tasks.map(task => task.task_id)).toEqual(taskIds);
    for (const [position, task] of feature.tasks.entries()) {
      expect(task).toEqual({ task_id: taskEntries[position]!.task_id, index: taskEntries[position]!.index });
      expect(exists(task.index)).toBe(true);
      const index = readJson<TaskIndex>(task.index);
      expect(index.schema_version).toBe(2);
      expect(index.task_id).toBe(task.task_id);
      expect(index.projects.map(project => project.id)).toEqual(['shiploop']);
      expect(index.projects[0]!.tests).toHaveLength(1);
      const selected = index.projects[0]!.tests[0]!;
      expect(selected.file).toBe(taskEntries[position]!.test);
      expect(selected.all).toBe(true);
      expect(selected.level).toBe('unit');
      expect(exists(selected.file)).toBe(true);
    }
    const handoff = readJson<HandoffIndex>(handoffPath);
    expect(handoff.feature_union.index).toBe(featurePath);
    expect(handoff.feature_union.tests).toEqual(taskEntries.map(task => task.test));
  });

  it('四层清单与真实 Phase 索引对应，并保持真实资源与 P09-13 为 not_run', () => {
    const handoff = readJson<HandoffIndex>(handoffPath);
    expect(handoff.schema_version).toBe(1);
    expect(handoff.kind).toBe('handoff');
    expect(handoff.task_id).toBe('F-011');
    expect(handoff.requirements_sha256).toBe('75f63dd51018a028d8764978e5d19a4f2e7bcfdf25a3c30565c54ea49f507d6f');
    expect(handoff.baseline_head).toBe('fde689bc4067edbb6dd942570c39cc21e6847364');
    expect(handoff.adapter).toEqual({
      runtime_id: 'codex', contract_version: 2, adapter_version: '1.0.0',
      sdk_version: '0.155.1', cli_version: '0.155.1',
    });
    expect(handoff.status).toEqual({
      task_local: 'executed', feature_union: 'not_run', phase_real_resources: 'not_run',
      p09_13_real_cli_model: 'not_run', node_matrix: 'not_run', macos_real_process: 'not_run',
    });
    expect(handoff.verification_gaps).toEqual([
      'local typecheck exit 1: preexisting codex-work-runtime.ts TS2339/TS2322; not part of F-011 diff',
    ]);
    expect(handoff.task_local.check_key).toBe('p09-f09-t011');
    expect(handoff.task_local.entry).toBe('test/modules/p09/f09/t011.test.ts');
    expect(handoff.task_local.status).toBe('executed');
    expect(handoff.task_local.result).toEqual({
      exit_code: 0, test_count: 5, node: '22.19.0', platform: 'darwin', arch: 'arm64',
    });
    expect(exists(handoff.task_local.entry)).toBe(true);
    expect(handoff.phase.indexes).toEqual(phaseIndexes);
    expect(handoff.phase.status).toBe('not_run');
    expect(handoff.phase.groups).toEqual([
      'normal', 'security', 'audit', 'duplicate-command', 'timeout-cancel-orphan', 'native-resume-boundary',
    ]);
    expect(handoff.phase.requires).toEqual(expect.arrayContaining([
      'CommandProcessPort', 'temporary git worktree', 'SQLite', 'Core authorization', 'loopback HostClient', 'temporary dataRoot',
    ]));
    expect(handoff.p09_13).toMatchObject({ entry: null, status: 'not_run' });
    expect(handoff.p09_13.requires).toEqual(expect.arrayContaining([
      'explicit authorization', 'real Codex CLI', 'real model smoke', 'Node 22/24/26 macOS matrix',
    ]));

    for (const phaseIndexPath of phaseIndexes) {
      expect(exists(phaseIndexPath)).toBe(true);
      const phase = readJson<PhaseIndex>(phaseIndexPath);
      expect(phase.phase_status).toBe('not_run');
      for (const project of phase.projects ?? []) {
        for (const selected of project.tests) {
          expect(exists(selected.file)).toBe(true);
          expect(['task', 'integration']).toContain(selected.level);
        }
      }
      for (const group of phase.groups ?? []) {
        expect(group.status).toBe('not_run');
        expect(exists(group.entry)).toBe(true);
      }
    }
  });

  it('文档完整记录稳定错误、身份映射、sandbox/认证边界和恢复拒绝原因', () => {
    const doc = read(docPath);
    const reasons = [
      'codex_cli_missing', 'codex_version_unknown', 'codex_version_incompatible', 'required_capability_unavailable',
      'codex_authentication_unavailable', 'codex_preparation_invalid', 'codex_profile_unavailable',
      'codex_native_not_verified', 'codex_process_input_limit', 'codex_process_limit', 'codex_factory_invalid',
      'codex_scope_bound_invalid', 'codex_work_required', 'codex_stale_execution', 'codex_invocation_conflict',
      'codex_invocation_capacity', 'codex_initial_input_only', 'codex_execution_terminal', 'codex_prepared_input_drift',
      'codex_unknown_frame', 'codex_native_session_invalid', 'codex_native_session_conflict',
      'codex_recovery_native_identity_missing', 'codex_recovery_event_identity_missing',
      'codex_recovery_event_identity_conflict', 'codex_event_after_terminal', 'codex_event_backpressure',
      'codex_output_failed', 'codex_output_incomplete', 'codex_process_exit', 'codex_missing_terminal',
      'codex_native_failure', 'codex_recording_gap', 'codex_consumer_closed', 'codex_process_lost',
      'codex_start_unknown', 'codex_checkpoint_unsupported', 'codex_recovery_source_unavailable',
      'codex_source_identity_mismatch', 'codex_source_not_unfinished', 'codex_source_stop_unconfirmed',
      'codex_writer_not_exclusive', 'codex_recovery_archive_corrupt', 'codex_recovery_authority_changed',
      'codex_recovery_rejected', 'codex_recovery_tool_state_unknown', 'codex_recovery_model_mismatch',
      'codex_recovery_version_incompatible', 'codex_recovery_native_identity', 'codex_recovery_boundary_invalid',
      'invalid_limits', 'output_limit', 'line_limit', 'queue_backpressure', 'invalid_json', 'truncated_line',
      'required_recovery_unavailable', 'required_permission_unavailable', 'required_isolation_unavailable',
    ];
    for (const reason of reasons) expect(doc).toContain(reason);
    for (const kind of ['missing_runtime', 'configuration', 'authentication', 'permission', 'protocol', 'process']) {
      expect(doc).toContain(kind);
    }

    for (const value of ['commandId', 'invocationId', 'providerSessionId', 'Core 回执', '0.155.1', '--json',
      '--ignore-user-config', '--sandbox', '-C', 'resume', 'stdin', '--last', 'read-only', 'workspace-write',
      'checkpoint', 'executionRecovery', 'conversationResume', 'nativeHistory', 'nativeFork', 'modelSwitchOnResume',
      'unverified', 'unsupported', '强 OS 沙箱', '不宣称', 'Pi 默认路由', 'P09-11', 'P09-12', 'P09-13',
      'not_run', 'Node 22', 'Node 24', 'Node 26', 'macOS', '临时 dataRoot', 'fake CLI', '不授予', '受测 SHA',
      '证据引用', 'timed_out', 'cancelled']) {
      expect(doc).toContain(value);
    }
    expect(doc).toMatch(/commandId.*invocationId.*providerSessionId/s);
    expect(doc).toMatch(/不要求相同|不强制相同|不把三者.*相同/s);
  });

  it('文档与索引引用可解析且不泄露凭据、私有认证路径或伪造通过结论', () => {
    const doc = read(docPath);
    const referenced = [...doc.matchAll(/`((?:test|packages|docs|scripts)\/[A-Za-z0-9._/-]+)`/g)]
      .map(match => match[1]!);
    expect(referenced.length).toBeGreaterThan(10);
    for (const path of referenced) expect(exists(path), path).toBe(true);

    const forbidden = [/\/Users\//, /\/home\//, /auth\.json/i, /Bearer\s+[A-Za-z0-9._-]+/,
      /sk-[A-Za-z0-9]{8,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];
    for (const pattern of forbidden) expect(doc).not.toMatch(pattern);
    for (const claim of ['Phase 已通过', 'Phase 验收通过', 'Feature 门禁已通过', '真实 CLI 已验证',
      '真实模型调用成功', '生产路由已接入', '强 OS 沙箱已提供', 'checkpoint 已支持']) {
      expect(doc).not.toContain(claim);
    }
    expect(doc).toContain('fde689bc4067edbb6dd942570c39cc21e6847364');
    expect(doc).toMatch(/最终.*SHA.*Core/);
    expect(doc).toMatch(/fake CLI.*不能|不能.*fake CLI/s);
  });
});
