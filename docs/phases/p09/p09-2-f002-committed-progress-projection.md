# P09-2 / F-002 已提交事实到 Run 节点的只读投影

本实现接入现有 `createExecutionProgressLog`，使用 F-001 的观测契约和 P09-1 的双输出。业务状态、SQLite 迁移、通知发送和执行/恢复算法不变。投影器读取已提交事实；同连接仍在事务中时本轮立即延后，不输出未提交事件、不推进辅助游标。文件写入只涉及既有 Batch 日志与观测检查点。

## 权威来源与唯一采集归属

可执行映射位于 `application/execution-progress-projection.ts` 的 `PROGRESS_NODE_SOURCES`。后续钩子接入时必须沿用这份归属表，不能为已有持久来源的同一步生成另一个 Host 逻辑事件。

| 节点 | 权威来源与历史边界 |
| --- | --- |
| task.claimed | 已提交 `task.claimed` state_event；认领事实自身表示成功 |
| session.started / session.finished | `work.session.updated` 冻结状态、原事件 ID/sequence/occurred_at；Session ended/stopped 本身不能证明 Runtime 成功或 Task passed，finished 保留 unknown |
| run.pause.requested / run.resume.requested / run.cancel.requested | 既有 pause/resume/cancelling 事件含命令准入，输出 pending_reconciliation，不从当前 Run 状态推断已停止或重新执行 |
| run.finished | cancelled 事件证明取消；ended 仅使用事件自身 status，缺失则 unknown |
| execution.failed / execution.retry.scheduled / execution.waiting_manual | 冻结的 Attempt 更新状态 / action_required 事件；不从后来 Attempt 状态倒填历史结果 |
| feature.closeout.completed | finalized / finalization_blocked 的已提交事件，分别说明收尾成功 / 需处理；缺少精确执行引用时只记录关联缺口 |
| verification.started / verification.finished | 精确 Project/Run/Task/Attempt 的 verification_batches；started_at 为不可变初始事实，source revision 固定 1；finished 使用终态持久 revision、ended_at 和批次结果。不会选择“任务最新批次” |
| git.commit.completed | git.operation.settled 的冻结 aggregate_revision/status，加同项目 git_operations 的不可变操作身份；覆盖 task_commit、feature_final_commit、integration_commit。历史核对不使用最新行 revision/status 代替事件修订 |
| notification.delivered / notification.delivery.finished | notification_delivery_results 的持久 `(delivery_id, attempt)` 和发生时间，通过 delivery → 原始 state_event 核对身份。成功必须有成功结果和回执；排队/发送中不算 delivered；投递 Attempt 与 Work Attempt 分开 |
| git.push.completed | F-006 受控 push 边界持久观测回执；同 operation 的每次真实写入独立身份，完成必须核对业务回执，缺起止时间保持未知。见 [Git 观测](p09-2-f006-git-observation.md) |
| run.started / execution.preflight.completed / run.paused / run.resumed | 后续 Task 的提交后受控钩子。`post_commit_hook` 是采集责任标记，不是 F-001 source.kind |

Git 意图登记、排队、工作区/集成/返工等原文本进度保留，但不会因此制造上述节点的成功。验证节点仅通过精确事件引用或当前活动 Attempt 发现，启动前没有被扫描的整个链路不能据此宣称完整。

## 身份关联与缺口

`resolveProgressIdentity` 只提供按 ID 读取 Run、Attempt、Session、Task 所属 Feature 的窄接口，没有 latest/list 查询能力。事件列、聚合 ID、冻结 payload 和操作引用同时提供身份时必须一致，逐层核对项目、Run、Feature、Task。Task 终态可用 resultRef 精确找到验证批次；批次和 Git 操作引用也必须与显式身份一致。

Session 自身的不可变 attempt_id 可以证明历史关联；Attempt 当前 session_id 指针不能补到历史事件，也不能因后来指针前移而拒绝原 Session。跨项目、冲突、缺失引用或读取异常分别返回受控代码，不选择最新 Run/Attempt。无法关联的源事件保留在业务事实源；本轮输出缺口样本而不挂到其他 Run。

`diagnostics()` 返回本轮最多 16 种 gap 代码及有界的源事件样本。生产组合根通过 `onGap` 写 `execution.progress.gap`，只带受控 errorCode 和安全的 projectId/eventId/sequence；不带 payload、异常正文、路径或凭据。同轮同代码只报一次。元数据标签失败退回已核对的安全实体 ID，不阻止其他目的端。

## 游标、重放与有界失败

- `logs/batches/.cursor` 继续使用原整数格式；不存在时仍读取 `logs/runs/.cursor`，不改写旧文件。首次没有可用游标时从当前 state_events 高水位开始，并明确记录 `progress_started_at_high_water`。损坏/不可读游标另报 unavailable，不能声称恢复了先前未采集历史。
- 事件每轮读取最多 257 行、处理 256 行，第 257 行只表示截断；下一轮从已处理序号继续。序号空洞/检查点超前有明确缺口，超前时从 0 有界重放现存事实，不修业务数据。单条坏 JSON、关联失败和输出失败都不会卡住整页，辅助 cursor 保存失败也继续推进本进程内存水位。
- 通知使用独立的 `.notification-cursor.json`（v1，rowid + 结果 ID 锚点），通过同目录临时文件原子替换。首次从当前结果高水位开始并报告 gap。rowid 只用于扫描，不参与逻辑 eventId；锚点漂移时记录 gap，再按批重放现有结果，避免将 VACUUM/恢复后的物理行号冒充稳定源身份。结果删除或启动前从未采集的事实仍可能缺失。
- 观测 ID 继续由 F-001 计算。state_event 使用原 event ID；Git 使用冻结事件修订；验证使用批次的确定修订；通知使用持久 delivery/attempt。默认 streamId 是绝对 dataRoot 的 SHA-256 命名空间，不输出目录。可信装配可以传入稳定的 opaque streamId；迁移数据根时需明确保留或重新绑定该命名空间。
- 进程内去重缓存上限 2048，验证单个精确 Attempt 读取上限 256；超过范围明确报截断。缓存淘汰、显式回放、检查点写失败后的重启都可能重发同一逻辑 eventId；消费者必须按 ID 去重，不能将本功能当作 exactly-once 审计，也不能仅用发生时间推断跨源因果顺序。

## 输出兼容与隔离

一份摘要同时进入 Batch 文本、Batch JSONL 和既有 operational mirror。可投影节点在同一次结构化发射中增加 F-001 eventId/stage/status/operationId/sequence 等摘要，事件名为 `execution.progress.<node 中的点替换为下划线>`，不另发一份“旧结构化节点”造成双计数；原文本标签/时间和 heartbeat 保留。心跳是当前活动摘要，不是 run.started 或历史节点的替代证据。

P09-1 JSON 的 time 仍是写入时间；观测对象的 occurredAt 是来源时间，文本也使用来源时间。结构化摘要是 F-001 已约定的有损映射，不能从 JSON 摘要反向还原完整观测封套。既有 Attempt 用量/错误/耗时摘要继续读取该精确 Attempt 的当前持久指标，不声称是事件发生时的指标快照；节点结果以冻结事件/操作来源为准。

结构化输出、文本输出、mirror 和游标错误分别隔离，一次失败不会改变业务返回值、状态、预算、续租或派发。输出失败按本轮代码限频，坏事件不无限同步重试；重试业务或恢复执行仍由既有 Core 控制。日志轮转、大小上限和路径保护沿用原写入器。

## 验证与后续门槛

Task 索引：`test/index/phases/P09/features/P09-2/tasks/F-002.json`。纯冻结事实、替身身份读取器和输出端检查覆盖旧/新 Run、跨项目/Feature/Task 拒绝、当前 Session 指针前移、重复/乱序/缺引用、Git 历史修订、验证批次、通知成功回执与投递次数以及双输出隔离。最小 SQLite 定向回归仅检查本次关联改动和既有进度兼容；参考夹具补齐实际已存在的 feature_id、Session 项目/Attempt 身份列，未削弱原断言。

Phase 必需索引：`test/index/phases/P09/features/P09-2/phase-integration.json`。新 `execution-progress-persistence-phase.test.ts` 登记真实 SQLite 文件重开、事务中延后/回滚不可见、游标落盘/诊断重放、单坏事件/游标写故障和通知结果重开/锚点漂移。这里的夹具是最小真实 SQLite 事实表，不代替全迁移/生产 Host/Runner 场景。该文件本次 Runtime **not_run**，后续 P09-2 场景/Phase 入口必须包含此索引并独立验证，不能因 Task 局部通过将其删去或记为通过。

更广的通知身份、开始通知、安全日志和 F-001 契约回归只登记交 Nezha。具体本地通过文件、失败/修正日志和最终工程检查见 Harness 的 F-002 runtime-logs 与 progress.md。没有执行 Feature/Phase/全仓门禁、真实模型或外部通知，也未修改正式 Task/Feature 状态。
