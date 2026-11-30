# 停止、排空与 Phase 交接（F-006）

本次只接模型事件和一致性校验，不新增监督器、Host 状态机、迁移或恢复引擎。SQLite、既有生命周期/CAS 和停止端口继续拥有写入、隔离及释放权；模型没有 actor、kill、租约释放或定时重试。

## 实际接线

- `createSqliteAtomicCommandStore(..., ..., { runStop: true })` 在原取消原语前调用 `guardRunCancel`。命令授权、去重、revision、终态和停止未知的原有分支仍生效。无进程取消产生的历史 `cancelled` 仅作为原持久事实，不能当作模型 `stopped` 的证明。
- `createExecutionStopControl({ ..., runStopModel: true })` 复用已提交的 operation，先调用现有 Runtime/Verifier 端口，再发布停止证据，最后在原短事务收口。`StopProgress` 分别表达请求接受、进程停止、记录结算、资源可释放；停止 operation 的 `stopped` 不等于 Run 模型的 `stopped`。活动/租约未清、Verifier 未停、记录未 flush 或停止事实未知均不能授予模型停止成功。
- 停止证据发布前后都核对 Attempt 的 owner、hostInstanceId、executionVersion；事务内重读 operation revision。旧结果不更新新执行版本。资源探测失败不能落入无进程成功分支；未知时保留占用，沿原路径 interrupted/quarantined。
- `createExecutionService({ ..., runStopModel: true })` 在关闭新准入后从现有 DAG/SQLite 读当前 Run，适配 `graceful-shutdown`；模型必须保持原状态且只返回 `drain-host`。已确认安全的上下文继续使用原 drain。缺少停止证明的 `cancelled` 委托原排空/恢复路径，不据此投影 `stopped`。
- 上述是受信模块装配参数，默认关闭，独立注册项从 `ports/run-verification-poc/index.ts` 导出。统一装配开关及跨层错误/日志关联仍属于 F-009；本次不新增 CLI 参数或 wire 字段。

Host 继续只通过 `HostActivityGate`、execution drain、`prepareTeardown`、`releaseAfterTeardown` 收尾。排空未确认保留锁；已确认后先关闭 listener/Core、按实例清理，再释锁。`shutdownSafe` 仅允许原安全关闭，不允许恢复、忘记上下文、Run 成功或资源释放。重启从 SQLite 和现有 startup recovery 重建，不持久化/恢复模型内存，不自动接管执行。

## Task 证据

正式入口：`test/modules/p09/f04/t006.test.ts`。使用受控 Promise、假时钟、屏障、真实工厂/注册项与有界端口替身，不启动真实 Host、进程或数据库。

实际红灯包括：旧 executionVersion 完成误报停止、资源探测失败误报无进程停止、停止模型未接线、取消事务模型未接线、证据发布窗口身份漂移仍提交停止成功。对应回归通过后保持断言。Host 既有行为直接复用，不虚构其红灯。

局部类型入口：`test/modules/p09/f04/t006.tsconfig.json`，只选择本 Task 单元/Phase 资产及其导入依赖，不运行全仓 typecheck/build。

## Phase 必需组（本 Task 均为 not_run）

以下是可执行测试资产及保留的原适用回归；Core 必须显式运行并保存证据。局部替身通过不能替代这些组，Node 22/24/26 矩阵均待 Phase 安排。

| 场景 | 真实资产 | 屏障、核验和证据 |
| --- | --- | --- |
| 模型启用后的父/子进程停止、未知停止隔离 | `test/modules/p09/f04/stop-host.phase.test.ts` 的进程组 | 临时 Git/SQLite/workspace 中父子写入 heartbeat；提交取消后调用 stop。成功核验各 PID 缺席与写入终止；未知核验 interrupted/quarantined、Run cancelling、第二次 launch 被拒。输出 `F006_PHASE_EVIDENCE` 含 PID 出生身份、operation、lease、Run revision、Attempt executionVersion；finally 走既有控制器清理并断言进程缺席。 |
| 真实检查进程、身份失配、探测失败 | `test/modules/execution/control/p03-9-f003-execution-stop.test.ts` 的 Runtime/Verifier/identity 组 | 受监督检查父子进程忽略 SIGTERM；AbortSignal 经原 CommandProcess 停止和升级；核验组缺席、证据与占用。失配出生身份/探测异常时不误杀、不释放。 |
| 正常结算/记录排空 | `test/modules/runtime/p03-6-execution-stopping.test.ts` | 真实停止、结算后才 retention；核验 Attempt、工作区及租约，close 必须确认。 |
| 临时 Host 保锁、关闭顺序和重启 | 新 Phase 文件的 Host 组；`test/modules/host/host-stop-lifecycle.test.ts` | 新资产在真实临时 dataRoot 下排空未确认→竞争获锁拒绝→显式重试确认→清理发现→获锁→重启新实例；Host 原回归保留真实信号、HTTP 回执顺序及 drain 屏障前第二写入者拒绝。证据由 `env.evidence.record` 保存。 |
| 重启核对停止、现场身份及隔离 | `test/modules/recovery/p03-9-f005-startup-recovery.test.ts` | 剩余 preparing/executing/verifying 栅栏、孤儿进程、出生身份不符、owner/version 失配、探测抛错；停止确认前不 ready、不启动 Runtime，保存隔离与诊断。 |
| 崩溃窗口和显式 resume | `test/modules/recovery/p03-9-f016-host-kill-recovery.test.ts`；`test/modules/recovery/p03-9-f008-workflow-resume.test.ts` | 真实临时 Host SIGKILL、仍写入工具组、Verifier 边界、未结算结果；核对工作区/Git/证据后才允许显式继续，缺 Manifest 或现场漂移拒绝。`continue-once-fenced-budget` 用例验证替换后旧结果不能覆盖新 executionVersion，预算累计不重置。 |

Phase 执行需记录受测 SHA、Node、实际命令/退出码、PID 出生身份、组成员缺席、标记写入停止、锁/租约和 SQLite 前后行、Artifact 引用及清理结果。现有测试日志或临时文件不构成已归档证据；Core 应保留该组输出和证据记录后再清理临时现场。本 Task 不运行上述真实集成，不操作正式 dataRoot，不重装/停止/重启正式 Host，不签署 Phase 验收。
