export const F012_REQUIREMENTS_SHA256 = '67ab94c5d0abb07c1863a717869c6fd20df3465cf9a90cf8091fab84fa915022';
export const F012_DOC_PATH = 'docs/phases/p09/p09-11-f012-migration-acceptance.md';
export const F012_EVIDENCE_PATH = 'docs/phases/p09/p09-11-f012-evidence.json';
export const F012_FEATURE_INDEX_PATH = 'test/index/phases/P09/features/P09-11/feature.json';
export const F012_TASK_INDEX_PATH = 'test/index/phases/P09/features/P09-11/tasks/F-012.json';
export const F012_PHASE_INDEX_PATH = 'test/index/phases/P09/features/P09-11/f012-phase-integration.json';
export const F012_REQUIRED_TEST_PATHS = Object.freeze([
  'test/modules/p09/f11/t001.test.ts', 'test/modules/p09/f11/t002.test.ts',
  'test/modules/p09/f11/t003.test.ts', 'test/modules/p09/f11/t004.test.ts',
  'test/modules/p09/f11/t005.test.ts', 'test/modules/p09/f11/t006.test.ts',
  'test/modules/p09/f11/t007.test.ts', 'test/modules/p09/f11/t008.test.ts',
  'test/modules/p09/f11/t009.test.ts', 'test/modules/p09/f11/t010.test.ts',
  'test/modules/p09/f11/t011.test.ts', 'test/modules/p09/f11/t012.test.ts',
]);
export const F012_LAYERS = Object.freeze([
  { id: 'task-local', status: 'executed', scope: 'test/modules/p09/f11/t012.test.ts only', evidence: '局部索引、场景、证据格式守护；真实跨层场景未运行' },
  { id: 'feature-gate', status: 'not_run', scope: 'P09-11 Task 索引并集及 typecheck/build/check:boundaries', evidence: '由 Core 按受信配置执行；本 Task 未运行' },
  { id: 'phase-integration', status: 'not_run', scope: '真实 SQLite/Git/Host/HostClient/进程与跨层故障场景', evidence: 'Phase 必需集登记但未运行' },
  { id: 'ci-full-repo', status: 'not_run', scope: '全仓回归与 Node 22/24/26 矩阵', evidence: '本 Feature 未执行，交 P09-13 独立授权' },
]);
const scenario = (id: string, group: string, trigger: string, expectedFacts: string[], evidenceClasses: string[]) => ({
  id, group, trigger, expectedFacts, evidenceClasses, status: 'not_run' as const,
});
export const F012_SCENARIOS = Object.freeze([
  scenario('CFG-LAYERS-YAML-JSON', 'configuration', '三 Runtime YAML/JSON 导入并设置、移除 global/project/Phase/Feature/Task 覆盖', ['effective 来源', '持久值', '命令回执', '诊断只读性'], ['sqlite-snapshot', 'host-client-query', 'command-receipt']),
  scenario('CFG-WATCH-CAS-BARRIER', 'configuration', 'watch 屏障交错有效更新、坏文件与外部 CAS', ['后续 Task 生效', '坏文件保留旧值', '冲突不覆盖他人', '屏障就绪/放行'], ['file-digest', 'revision-before-after', 'host-client-query']),
  scenario('TX-CAS-ROLLBACK-REPLAY', 'transaction', 'F-003 CAS、全局依赖漂移、事件/回执失败与丢响应重放', ['SQLite 前后值', 'revision', '事件数量', '回执数量'], ['sqlite-snapshot', 'event-count', 'receipt-count']),
  scenario('FREEZE-SESSION-A-TASK-B', 'freeze', '活动 Session A 与后续 Task B 更新和准备-认领交错', ['请求摘要', '输入制品摘要', 'Attempt/Session', '预算事实'], ['input-digest', 'sqlite-attempt-session', 'budget-fact']),
  scenario('REJECT-PROCESS-BOUNDARY', 'rejection-process', '未知 Runtime、缺引用、撤销/过期、白名单外模型、非法 sandbox/命令、超时取消和停止不确定', ['实际 argv/cwd/env', '退出状态', '停止证据', '目录前后摘要'], ['process-launch', 'exit-stop-evidence', 'config-dir-digest']),
  scenario('DELIVERY-EVIDENCE-P09-13', 'delivery-record', '按 SHA、配置/输入摘要、Node、Runtime/provider/model、场景和证据引用登记交接', ['受测 SHA', '运行矩阵', '场景身份', 'evidence reference'], ['evidence-json', 'node-matrix', 'not-run-status']),
]);
