/**
 * P09-7 / F-012 pure documentation and layered-acceptance matrix data.
 * Importing this module performs no filesystem, Host, SQLite or process access;
 * the t012 guard reads the real files separately.
 */
export const F012_DOC_PATH = 'docs/phases/p09/p09-7-f012-migration-acceptance.md';
export const F012_EVIDENCE_PATH = 'docs/phases/p09/p09-7-f012-evidence.json';
export const F012_FEATURE_INDEX_PATH = 'test/index/phases/P09/features/P09-7/feature.json';
export const F012_TASK_INDEX_PATH = 'test/index/phases/P09/features/P09-7/tasks/F-012.json';
export const F012_F010_PHASE_INDEX_PATH = 'test/index/phases/P09/features/P09-7/f010-phase-integration.json';
export const F012_F011_PHASE_INDEX_PATH = 'test/index/phases/P09/features/P09-7/f011-phase-integration.json';
export const F012_F008_PHASE_INDEX_PATH = 'test/index/phases/P09/features/P09-7/f008-phase-integration.json';
export const F012_REQUIREMENTS_SHA256 = 'c842523fd3ed52316a1a0f822c1843f72a38556097a7a1d574f8c27ed8157216';

export type F012LayerId = 'task-local' | 'feature-gate' | 'phase-integration' | 'ci-full-repo';
export interface F012Layer {
  readonly id: F012LayerId;
  readonly status: 'executed' | 'not_run';
  readonly scope: string;
  readonly evidence: string;
}
export const F012_LAYERS: readonly F012Layer[] = Object.freeze([
  Object.freeze({ id: 'task-local', status: 'executed', scope: 'test/modules/p09/f07/t012.test.ts only',
    evidence: 'Task 局部 Node 22.19.0 定向检查；不包含 t001～t011 重跑' }),
  Object.freeze({ id: 'feature-gate', status: 'not_run', scope: 'F-001～F-012 Task 索引领受信并集 + typecheck/build/check:boundaries',
    evidence: '由 Core 在全部 Task 通过后按配置执行；本 Task 未运行' }),
  Object.freeze({ id: 'phase-integration', status: 'not_run', scope: 'Phase 必需场景去重清单及受影响真实回归',
    evidence: '真实 Host/SQLite/Git/进程组合未运行；F-010 四个 Phase 资产尚未交付' }),
  Object.freeze({ id: 'ci-full-repo', status: 'not_run', scope: '全仓历史回归、release-ci、node-compatibility CI',
    evidence: '仅核对 workflow 配置；无 CI 运行记录，不在本 Task 触发' }),
]);

export type F012ScenarioGroup =
  | 'execution' | 'evidence' | 'security' | 'recording'
  | 'delivery' | 'fencing' | 'unknown-stop' | 'authorization' | 'pi-bridge';
export type F012AssetStatus = 'present' | 'registered_not_present' | 'existing_regression';
export interface F012Asset {
  readonly path: string;
  readonly filter?: string;
  readonly registeredBy: string;
}
export interface F012PhaseScenario {
  readonly id: string;
  readonly group: F012ScenarioGroup;
  readonly sources: readonly string[];
  readonly trigger: string;
  readonly components: readonly string[];
  readonly expectedFacts: readonly string[];
  readonly evidenceClasses: readonly string[];
  readonly assets: readonly F012Asset[];
  readonly assetStatus: F012AssetStatus;
  readonly status: 'not_run';
}

const commonComponents = Object.freeze([
  'Harness Adapter', 'ExecutionService', 'Recorder', 'SQLite', 'HostClient', 'CommandProcessPort', 'Git',
]);
const define = (
  id: string,
  group: F012ScenarioGroup,
  sources: readonly string[],
  trigger: string,
  components: readonly string[],
  expectedFacts: readonly string[],
  evidenceClasses: readonly string[],
  assets: readonly F012Asset[],
  assetStatus: F012AssetStatus,
): F012PhaseScenario => Object.freeze({
  id, group, sources: Object.freeze([...sources]), trigger,
  components: Object.freeze([...components]), expectedFacts: Object.freeze([...expectedFacts]),
  evidenceClasses: Object.freeze([...evidenceClasses]), assets: Object.freeze([...assets]),
  assetStatus, status: 'not_run' as const,
});
const faultAsset = (filter: string): F012Asset => Object.freeze({
  path: 'test/phase/p09/harness-faults.test.ts', filter, registeredBy: 'F-011',
});
const f010Asset = (file: string): F012Asset => Object.freeze({
  path: `test/phase/p09/${file}`, registeredBy: 'F-010',
});

/**
 * Deduplicated union of every Phase-required condition registered by F-001..F-011.
 * F-010 and F-011 assets are kept as separate evidence classes even where both
 * exercise the same ExecutionService path; a duplicate scenario would lose its
 * own durable/process/side-effect evidence binding.
 */
export const F012_PHASE_SCENARIOS: readonly F012PhaseScenario[] = Object.freeze([
  define('H7-NORMAL-EXECUTION', 'execution',
    ['F-001', 'F-002', 'F-003', 'F-007', 'F-009', 'F-010'],
    '经公开 Core/Host 授权链创建一次执行，使用临时 dataRoot、真实 SQLite/Git、loopback HostClient 与 Fake/脚本化 Runner',
    ['Core authorization', 'Harness Adapter', 'ExecutionService', 'Recorder', 'SQLite', 'Git', 'HostClient', 'process supervisor'],
    ['session-attempt-identity', 'state-events', 'artifact-sha256', 'recording-watermark', 'runtime-start-budget',
      'core-verification-pending', 'git-head-refs-index-clean', 'fixture-file-diff'],
    ['host-session-query', 'sqlite-snapshot-sha256', 'artifact-sha256', 'git-refs-diff', 'process-launch-identity', 'fixture-file-diff'],
    [f010Asset('harness-normal-execution.test.ts')], 'registered_not_present'),

  define('H7-RESULT-USAGE', 'evidence',
    ['F-005', 'F-006', 'F-010'],
    'Host Session/报告查询在结果结算后读取结果引用与 usage，并重放重复事件/用量',
    ['Core settlement', 'Session query', 'Artifact verifier', 'SQLite', 'HostClient'],
    ['result-reference-scope', 'result-hash-size', 'usage-accounting-scope', 'event-watermark', 'duplicate-rejection'],
    ['host-session-query', 'artifact-sha256', 'sqlite-snapshot-sha256', 'usage-accounting'],
    [f010Asset('harness-result-usage.test.ts')], 'registered_not_present'),

  define('H7-SENSITIVE-OBSERVATION', 'security',
    ['F-002', 'F-005', 'F-007', 'F-010'],
    '在 prompt、env、模型正文、工具输出与错误中放入可识别秘密及代码标记，随后查询真实 Host/日志文件',
    ['Runtime', 'Recorder', 'structured log', 'node event', 'Host report', 'Artifact store'],
    ['prompt-boundary', 'environment-boundary', 'model-body-boundary', 'tool-output-boundary', 'error-boundary',
      'ordinary-log-summary', 'node-event-reference'],
    ['log-file-scan', 'host-report-query', 'artifact-sha256', 'sqlite-snapshot-sha256'],
    [f010Asset('harness-sensitive-observation.test.ts')], 'registered_not_present'),

  define('H7-RECORDER-FAILURE', 'recording',
    ['F-005', 'F-010'],
    '分别注入普通日志写入失败与 required Recorder 失败，保持业务事实并阻断后继',
    ['Recorder', 'ExecutionService', 'SQLite', 'HostClient', 'log sink'],
    ['ordinary-log-failure-is-observational', 'required-recorder-blocks-downstream', 'business-fact-retained',
      'usage-event-idempotency', 'cleanup-evidence'],
    ['sqlite-snapshot-sha256', 'log-file-scan', 'host-report-query', 'cleanup-record'],
    [f010Asset('harness-recorder-failure.test.ts')], 'registered_not_present'),

  define('H7-DELIVERY-DUPLICATE-START-SEND', 'delivery',
    ['F-003', 'F-007', 'F-009', 'F-011'],
    'prepare/start 已进入后由命名屏障重叠同 invocation 的 start，首次 send 中再重叠 send',
    commonComponents,
    ['one-process', 'one-input-prompt-hash', 'one-file-delivery', 'one-reservation', 'one-session', 'one-settlement'],
    ['process-launch-identity', 'sqlite-snapshot-sha256', 'fixture-file-diff', 'cleanup-record'],
    [faultAsset('[case:duplicate-start-send]')], 'present'),

  define('H7-DELIVERY-CANCEL-COMPLETE', 'delivery',
    ['F-003', 'F-004', 'F-011'],
    'cancel 与 complete 在同一命名屏障释放，并允许迟到取消',
    commonComponents,
    ['one-settlement', 'known-usage-retained', 'late-cancel-does-not-overwrite-result'],
    ['process-launch-identity', 'sqlite-snapshot-sha256', 'usage-accounting', 'cleanup-record'],
    [faultAsset('[case:cancel-complete]')], 'present'),

  define('H7-FENCING-LATE-GENERATION', 'fencing',
    ['F-003', 'F-009', 'F-011'],
    '暂扣旧事件和结果，既有 startup store 提交 fencing 后释放迟到通知',
    commonComponents,
    ['late-facts-rejected', 'current-generation-unchanged', 'durable-budget-unchanged', 'quarantine-retained'],
    ['sqlite-snapshot-sha256', 'host-session-query', 'process-launch-identity'],
    [faultAsset('[case:late-generation]')], 'present'),

  define('H7-FENCING-HOST-RESTART', 'fencing',
    ['F-002', 'F-008', 'F-009', 'F-011'],
    '独立停止旧写入者后关闭并重新打开两次临时 Host/Client，检查持久预算与投递事实',
    commonComponents,
    ['new-registration-no-process-cache', 'durable-budget-retained', 'no-prompt-replay', 'no-restart-side-effect'],
    ['sqlite-snapshot-sha256', 'host-session-query', 'process-launch-identity', 'fixture-file-diff'],
    [faultAsset('[case:host-restart]')], 'present'),

  define('H7-STOP-RESULT-FIRST', 'unknown-stop',
    ['F-004', 'F-011'],
    '受监督子进程写入后先发布 completed 结果，工具仍在写入',
    commonComponents,
    ['tool-still-writes', 'lease-quarantined', 'successor-blocked', 'completed-not-stop-proof'],
    ['sqlite-snapshot-sha256', 'fixture-file-diff', 'process-launch-identity', 'cleanup-record'],
    [faultAsset('[case:result-first]')], 'present'),

  define('H7-STOP-NONZERO-EXIT', 'unknown-stop',
    ['F-004', 'F-006', 'F-011'],
    '子进程写入屏障后父 Runner 真实 exit(7)，子进程继续写入',
    commonComponents,
    ['parent-exit-observed', 'child-still-writes', 'partial-records-retained', 'nonzero-not-completed'],
    ['process-launch-identity', 'sqlite-snapshot-sha256', 'fixture-file-diff', 'host-session-query'],
    [faultAsset('[case:nonzero-exit]')], 'present'),

  define('H7-STOP-TIMEOUT', 'unknown-stop',
    ['F-004', 'F-011'],
    '真实 CommandProcess 超时且 Runtime 停止证据不可取得',
    commonComponents,
    ['timed-out-retained', 'partial-usage-retained', 'quarantine-retained', 'no-automatic-refund'],
    ['sqlite-snapshot-sha256', 'host-session-query', 'usage-accounting', 'cleanup-record'],
    [faultAsset('[case:timeout]')], 'present'),

  define('H7-STOP-RUNNER-CRASH', 'unknown-stop',
    ['F-004', 'F-008', 'F-011'],
    '父 Runner 被真实 SIGKILL，受监督子进程继续写入',
    commonComponents,
    ['parent-exit-confirmed', 'child-still-writes', 'signal-retained', 'runner-exit-not-resource-stop'],
    ['process-launch-identity', 'fixture-file-diff', 'sqlite-snapshot-sha256', 'cleanup-record'],
    [faultAsset('[case:runner-crash]')], 'present'),

  define('H7-STOP-CONTROL-LOSS', 'unknown-stop',
    ['F-004', 'F-008', 'F-011'],
    '脚本 Runner 关闭实际 loopback 控制连接及 stdout/stderr，控制回执丢失而工具仍活跃',
    commonComponents,
    ['control-loss-recorded', 'active-tools-recorded', 'stop-unknown-retained', 'quarantine-retained'],
    ['process-launch-identity', 'log-file-scan', 'sqlite-snapshot-sha256', 'cleanup-record'],
    [faultAsset('[case:control-loss]')], 'present'),

  define('H7-AUTHORIZATION-ENV', 'authorization',
    ['F-002', 'F-010'],
    '真实环境白名单解析与真实 SQLite 授权快照核对；注入身份漂移和跨项目引用',
    ['Core authorization', 'trusted preparation', 'SQLite', 'HostClient', 'Artifact reader'],
    ['only-approved-environment', 'no-secret-serialization', 'authorization-snapshot-bound-to-attempt',
      'cross-project-and-drift-rejected'],
    ['sqlite-snapshot-sha256', 'host-report-query', 'log-file-scan', 'artifact-sha256'],
    [Object.freeze({ path: 'test/modules/runtime/p03-6-vertical-integration.test.ts', registeredBy: 'F-002' }),
      Object.freeze({ path: 'test/modules/runtime/p04-2-runtime-access.test.ts', registeredBy: 'F-002' })],
    'existing_regression'),

  define('H7-PI-LEGACY-BRIDGE', 'pi-bridge',
    ['F-008', 'F-009'],
    '真实受监督脚本 Runner 上重放同一请求、崩溃父进程并保留仍运行的工具',
    ['Pi v1 adapter', 'explicit v1 bridge', 'ExecutionService', 'Recorder', 'SQLite', 'CommandProcessPort'],
    ['same-request-replay-no-new-process', 'runner-crash-retains-events-usage', 'tools-running-stop-unknown',
      'native-session-evidence-only'],
    ['process-launch-identity', 'host-session-query', 'sqlite-snapshot-sha256', 'fixture-file-diff'],
    [Object.freeze({ path: 'test/modules/runtime/p04-1-pi-composition.test.ts', filter: 'factory-admission|factory-runner-crash', registeredBy: 'F-008' }),
      Object.freeze({ path: 'test/modules/runtime/p04-1-pi-stopping.test.ts', filter: 'core-retains-unknown-pi-stop', registeredBy: 'F-008' })],
    'existing_regression'),
]);

/** Evidence classes are different observation surfaces, not copies of prose. */
export const F012_EVIDENCE_SURFACES: Readonly<Record<string, string>> = Object.freeze({
  'host-session-query': '实际 loopback HostClient Session/报告查询结果，不是注入对象或测试帮助函数的返回值',
  'host-report-query': '通过实际 HostClient 读取 Session 报告/诊断投影，核对安全摘要、引用作用域与缺失字段',
  'sqlite-snapshot-sha256': '关闭前 SQLite serialize 的数据库快照、SHA-256、预算/代次/租约/结算行事实',
  'artifact-sha256': '授权正文制品的 artifactId、attempt scope、SHA-256 与字节数，由独立 reader 复核',
  'git-refs-diff': '临时仓库 HEAD、refs、index 与 tracked diff；未授权改动必须不存在',
  'process-launch-identity': 'launchId/PID/PGID/启动次数与 OS 进程清点，父子进程分别核对',
  'log-file-scan': '普通日志、节点事件与错误文件的逐项扫描；原始秘密和代码标记不得出现',
  'fixture-file-diff': '仅获准 fixture 文件的预期差异；其他工作树改动必须为空',
  'cleanup-record': '独立停止、进程组消失、Host/client/database 关闭与 finally 清理记录',
  'usage-accounting': 'usage basis/coverage/cumulative 范围、逐事件与最终结果去重、缺失保持 null',
});

export const F012_REQUIRED_TEST_PATHS = Object.freeze([
  'test/modules/p09/f07/t001.test.ts',
  'test/modules/p09/f07/t002.test.ts',
  'test/modules/p09/f07/t003.test.ts',
  'test/modules/p09/f07/t004.test.ts',
  'test/modules/p09/f07/t005.test.ts',
  'test/modules/p09/f07/t006.test.ts',
  'test/modules/p09/f07/t007.test.ts',
  'test/modules/p09/f07/t008.test.ts',
  'test/modules/p09/f07/t009.test.ts',
  'test/modules/p09/f07/t010.test.ts',
  'test/modules/p09/f07/t011.test.ts',
  'test/modules/p09/f07/t012.test.ts',
  'test/phase/p09/harness-faults.test.ts',
]);

export const F012_FIXTURE_PATHS = Object.freeze([
  'test/helpers/harness-f010/scenarios.ts',
  'test/helpers/harness-faults/scenarios.ts',
  'test/helpers/harness-faults/phase-fixture.ts',
  'test/helpers/harness-faults/writer.mjs',
  'test/helpers/p03-6/stopping-fixture.ts',
  'test/helpers/p03-6/input-binding-fixture.ts',
  'test/helpers/process-matrix.ts',
]);

export const F012_REQUIRED_DOC_TOKENS = Object.freeze([
  'P09-7', 'F-012', 'Harness', 'v1', 'v2', 'prepare', 'start', 'send',
  'HARNESS_CONTRACT_VERSION', 'RUNTIME_ADAPTER_CONTRACT_VERSION', 'HARNESS_VERSION_MAPPING',
  'legacy_start_on_first_send', 'createPiHarnessBridge', 'createLegacyHarnessBridge',
  'createHarnessPreparation', 'createStaticRuntimeRegistry', 'createRuntimeExecutionService',
  'createFakeHarness', 'createHarnessContractScope', 'stable', 'not_run',
  'Node 22.19.0', 'Node 24.14.1', 'Node 26.7.0', 'macOS', 'arm64',
  'P09-13', 'Codex', 'Claude', 'Pi', '生产路由尚未接入', '负责人', 'pending',
  'Task 局部', 'Feature 门禁', 'Phase 集成', 'CI 全仓',
  '独立停止证据', 'usage', '事件顺序', '能力', '正式 Host', '临时 dataRoot',
]);
