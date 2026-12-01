# 事务事实适配与 SQLite 交接

F-004 的接入点是 `createSqliteAtomicCommandStore(session, options, { runPause: true })` 中 Run `queued/running` 的首次暂停。第三参数属于受信 Core 装配，不在命令 payload 或 wire schema 中；默认关闭。后续 F-005/F-009 负责扩展控制路径与产品级装配，本任务的真实注册项已在原子事务中调用校验。

`adaptTransitionFacts` 只选择已有 Run、Attempt、VerificationBatch 的归属、revision、executionVersion、owner、hostInstanceId、摘要和证据引用。`createSqlitePauseFactReader` 必须在调用方事务内读取；活动 Attempt 至多读取两条，多个活动身份拒绝；验证批次只读当前活动 Attempt 的最新一条。未读取的环境摘要、停止事实保持未知，不从状态或日志推断权限/停止确认。暂停不需要授权启动、预算预占或释放租约；原有命令授权、CAS 与调度认领门禁继续负责这些约束。

`assertModelTransition` 在提交时重新读取，逐字段核对准备身份、版本、证据、来源投影和拟写目标，支持 Run/Verification 两种流程投影。模型拒绝、未知事实或异常均中断本次转换；不捕获异常后继续写入。模型不保存 actor、不拥有事务、不执行 SQL UPDATE。暂停有活动 Attempt 时验证到 `pausing`；无活动 Attempt 时依次验证 `pause` 与 `pause-boundary` 到 `paused`。写入只调用既有 `requestExecutionPauseInTransaction`，返回目标/revision 不一致则抛错，由原事务回滚。终态、重复暂停、Batch/Feature 控制继续委托原语，后续任务再扩展模型覆盖。

命令层未改变：已有回执与摘要去重先于转换；拒绝回执与业务状态写入分别计算。事务失效后不能调用 guarded 原语；成功事件仍由原语在同一事务追加，失败不会提交事件。模型不增加调度信号或内存状态。

## 检查与交接

Task 入口：`test/modules/p09/f04/t004.test.ts`。使用替身事务/读取器及 Promise 屏障，覆盖准备后漂移、身份/版本冲突、未知事实、模型来源/目标失配、模型异常、原语失败、回滚、不唤醒、命令去重/摘要冲突/授权、真实原子注册与上下文失效。真实 SQLite 集成不由这些单元结果替代。

Phase 必需入口：`test/modules/p09/f04/phase-sqlite.test.ts`，本 Task 执行状态 **not_run**，不得 skip 或以局部通过签署集成结论。

- `same-revision-barrier`：临时数据库两个独立连接先固定相同 revision，经 Promise 屏障分别提交不同命令；恰有一个 completed 业务转换，另一个 stale revision 拒绝；胜者同 ID 重放不追加行/事件。核对 Run revision/status、Task、预算预占、Batch 与资源及唯一成功事件。
- `source/target`：临时真实库先认领 Attempt、建立验证批次及资源/预算事实；事务中注入模型来源或目标失配，验证业务原语未执行，Run/Task/验证行/预算/资源/事件全部不变。
- `transaction`：同样的真实事实，在原语执行并追加暂停事件后注入故障，事务回滚；上述整组事实必须与执行前完全一致。

场景记录触发、revision 与前后事实；Core 执行时保存受测 SHA、Node、结果引用和清理事实。夹具只使用临时 SQLite/Git，不访问正式 dataRoot，不重装或重启正式 Host。

保留原适用回归索引：`test/modules/commands/atomic-commands.test.ts`、`test/modules/execution/control/p03-9-f001-execution-pause.test.ts`、`test/modules/verification/p03-7-f002-verification-store.test.ts`、`test/modules/storage/sqlite/sqlite-cas-and-atomicity.test.ts`，以及 Phase 的并发、隔离、迟到结果基础回归。此任务未改变其实现或 schema/迁移器，未运行这些真实资源回归、全仓检查或 Node 22/24/26 矩阵。由 Core 的显式 Phase 检查承接。
