# P09-4 F-010：模型导出与 Phase 交接

状态：实现交付与 Task 局部单元检查已分别记录；真实 Phase 集成、P09-12 接线、P09-13 验收和人工门禁均为 `not_run`。本交接不签署 Phase、不解除人工阻塞，也不调用真实模型。

## 模型驱动导出

Core 入口为 `packages/core/src/ports/run-verification-poc/model-export.ts`，并由 `packages/core/src/ports/run-verification-poc/index.ts` 注册。`exportPocModel()` 每次创建既有 Run/Verification XState machine，读取其 `config.states`，按稳定排序生成状态、事件、转换和 Mermaid；`generatePocTransitionCases()` 从同一 topology 生成有界合法路径及每个状态至少一条非法事件样本。默认路径边界为 8，允许显式设置 1～32；环按 `source:event:target` 去重。

导出结果包含：

- Run 状态 `queued/preflight/running/pausing/paused/stopping/stopped/interrupted/failed/completed`，及 `preflight/dispatch/pause/pause-boundary/resume/stop/stop-observed/complete/fail/recover/graceful-shutdown/retry-final`。
- Verification 状态 `pending/running/passed/failed/repair_required/manual_approval_required/error/inconclusive`，及 `start/retry-verification/finish/continue-passed`。
- 转换边上的门禁说明、共享拒绝分支和稳定拒绝原因；Mermaid 节点同时覆盖模型状态。
- `sideEffects` 固定为 `actorStarted=false`、`io=false`、`businessCommand=false`。导出只读 machine topology，不启动 actor、Runtime、Host、SQLite、Git 或计时器。

测试 `test/modules/p09/f04/t010.test.ts` 使用独立状态/事件列表和业务不变量核对输出，没有把导出结果快照当作安全证明。它验证稳定重复导出、全状态覆盖、非法事件、边界/环去重、终态不可重开、暂停/停止/重试关键路径、门禁拒绝原因和无副作用。

## 兼容和限定接入点

F-001 的兼容边界仍由 `packages/core/src/ports/run-verification-poc/compatibility.ts` 和 `README.md` 约束：`succeeded → completed`；`cancelled` 只有停止 operation 已完成、停止事实确认、证据和结算/资源释放事实齐全时才解释为 `stopped`；`pausing`、`interrupted` 保持独立；无 Run 的 `preflight` 只表示本次预检，不生成 Run 或持久行。Verification 保留批次原始 `running/passed/failed/error/inconclusive`，模型的 `repair_required/manual_approval_required` 不替换 `verification_batches` 枚举。

PoC 开关默认为关闭，启用只经现有 Core 受信装配进入已选择的 Run/Verification 路径；关闭后继续走旧实现，不迁移、不改写历史行、不重置预算。模型拒绝继续沿 `PublicError`、Host `reasonCode` 和既有 CLI/HTTP/退出码结构传递，`model_facts_missing/model_facts_unknown/model_facts_conflict` 保持有界。SQLite 是权威事实源；模型不接受 CLI、日志或观测事件自报授权、预算、租约、审批或停止确认，也不绕过 CAS、唯一约束、资源占用、Git 条件或恢复事实。实际接入点限于 F-004～F-009 已登记的 application/adapter/ports，不扩大 Planner、Workspace 或 Git Integration。

## 影响核对和测试索引

最终 diff 的调用方影响是 Core PoC index 注册和 F-010 只读导出；没有公共 wire schema、SQLite schema/迁移、Host 协议、CLI 命令、Runtime 进程或 Git 原语变化。因此数据库约束、资源释放和恢复路径继续由既有 F-004～F-009 回归及 Phase 组核对；本 Task 新增的直接回归是 `test/modules/p09/f04/t010.test.ts`。真实索引为 `test/index/phases/P09/features/P09-4/tasks/F-010.json`，Feature 合集为 `test/index/phases/P09/features/P09-4/feature.json`；F-001～F-009 的本地测试索引也登记在同目录，引用现有 `t001.test.ts`～`t009.test.ts`。不修改 Harness Phase 共享文件。

四层执行范围如下：

| 范围 | 本交付状态 | 内容 |
| --- | --- | --- |
| Task 局部单元 | `passed` | `p09-f04-t010`，`test/modules/p09/f04/t010.test.ts` |
| 配置确认的 Feature 索引合集 | `not_run` | `test/index/phases/P09/features/P09-4/feature.json`，由 Core/受信配置去重执行 |
| 必要类型/构建 | `passed` | Core 局部 `tsc -p packages/core/tsconfig.json --pretty false` |
| Phase 集成 | `not_run` | 真实 SQLite/Git/进程/Host/CLI 组及 P09-12/P09-13 |
| 显式 CI 全仓 | `not_run` | 未运行 `npm test`、`npm run verify` 或 Phase acceptance |

## F-004～F-009 Phase 必需集成组

以下登记是交接候选范围，所有组在本 Task 保持 `not_run`。证据引用使用既有测试/夹具和 P09-2 交付文档；资产存在不等于场景通过。

| 组 | 触发条件与组件 | 成功/失败路径与屏障 | SQLite/Git/进程事实及证据引用 |
| --- | --- | --- | --- |
| F-004 CAS/重复命令 | 同一 revision 的两个 Core 连接提交控制转换；`atomic-commands`、`execution-store`、`verification-store` | prepare 后漂移、旧 owner/version、模型拒绝、原语异常均在提交屏障前失败；同 commandId 同摘要复用回执，冲突摘要拒绝；成功只允许一个 CAS 胜者 | 临时 SQLite 前后行、事件数、预算和资源须无部分变更；候选 `test/modules/p09/f04/phase-sqlite.test.ts`、`t004.test.ts`；实际 Phase `not_run` |
| F-005 暂停/恢复 | 活动 Attempt、无活动 Attempt、旧 owner、预算边界；pause/resume application 与 SQLite 生命周期 | 活动时 `pausing`，边界后 `paused`；resume 只处理缺失阶段，提交后唤醒；暂停/完成竞争由 CAS 决定，终态返回稳定拒绝 | 临时 SQLite Run/Attempt/预算/认领行，临时 Git/worktree HEAD 和清理；候选 `t005.test.ts`，既有 P03-9 pause/resume 回归；Phase `not_run` |
| F-006 停止及 Host 排空/重启 | 受监督父子进程、Verifier、HostActivityGate、未知进程/Host 身份 | 先取消和阻止新认领，再停止并确认；未确认保持 `stopping/interrupted` 和占用；排空屏障前保 Host 锁，确认后按原顺序关闭，重启须现场核对后显式 resume | 记录 PID 出生身份、锁/租约、SQLite 行、进程缺席和写入终止；候选 `t006.test.ts`、`stop-host.phase.test.ts` 及 P09-2 resilience 资产；Phase `not_run` |
| F-007 仅收尾重试/Git 回执 | 历史终态 Run 仅缺最终检查/审批/Git 交付；finalization planner/execution/completion、临时 Git 和本地 bare remote | 新建 finalization-only Run，旧 Run 不重开；Git 已生效但回执缺失先核对 HEAD/ref 再继续；漂移、预算或审批失效拒绝，不重复副作用 | SQLite 新旧 Run/预占计数、Git HEAD/ref/操作回执和清理；候选 `t007.test.ts` 及 P09-2 F-007 索引；Phase `not_run` |
| F-008 验证重试/人工门禁 | 检查开始/结束窗口新增人工阻塞、代码摘要漂移、旧 executionVersion、回执持久化中断；verification aggregate/completion/continue | 机器证据可保留但业务不自动通过；旧批次不可变；retry-verification 委托既有 resume recovery，人工 continue 与重跑检查区分 | SQLite verification batch/check/result/Task/Attempt、预算、资源和临时检查进程；候选 `t008.test.ts` 与 P09-2 F-005 集成索引；Phase `not_run` |
| F-009 跨层错误兼容/观测故障 | PoC 开关开/关，loopback Host/HostClient/CLI，合法/非法/过期命令和观测 sink 故障 | 错误保留 Core code/operation/reason、Host reasonCode、HTTP/退出码和重放；观测写失败不改变业务；模型异常 fail-closed，不静默放行 | 临时 SQLite 真实行、Host/CLI 返回、无 debug 快照正文/路径/凭据；候选 `t009.test.ts` 与 P09-2 F-009 接线范围；Phase `not_run` |

## P09-12/P09-13 交接

P09-12 负责把本 Feature 的模型注册、导出入口和配置索引接入阶段组合；P09-13 负责按上表及既有 P09-2 `f005/f006/f007/f010/f011/f012` 索引执行、去重和验收。交接必须覆盖 CAS/重复命令、暂停/恢复、活动及未知进程/Host 排空重启、仅收尾重试/Git 回执核对、验证重试/人工门禁和 Core/Host/CLI 跨层错误兼容。真实场景各自使用临时 `dataRoot`、独立 SQLite、临时 Git/worktree、local bare remote、Host 锁和证据目录；清理须在进程退出、锁释放和数据库核对后进行，并保留清理事实。

当前受测信息：Node `v22.19.0`；Task scoped check `p09-f04-t010`；局部命令为 `/Users/ganlu/.nvm/versions/node/v22.19.0/bin/node packages/core/src/adapters/process/scoped-check.ts p09-f04-t010 test/modules/p09/f04/t010.test.ts`；Task 结果退出码 `0`、3 个用例收集。Core 局部类型检查命令 `npx tsc -p packages/core/tsconfig.json --pretty false` 退出码 `0`。初次 TDD 红灯因缺少 `model-export.js`，退出码 `1`；之后绿灯已重验。SHA、Node 版本矩阵、真实 SQLite/Git/进程证据、Phase 集成和清理报告待 P09-12/P09-13 在干净受测提交上补齐，当前均 `not_run`。
