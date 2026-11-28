# P09-2 / F-006 Git 提交与推送观测

本 Task 延续 `a4481d32` / `2b7eb4d5` 的提交投影和 `e8eb27a0` 的正常续租竞争修复，补齐 push 观测。Core 业务状态、受控 Git 授权、停止核验、重试次数与远端核对政策继续由原交付协议决定。没有新增业务事实表或迁移。

## 来源与身份

- `git.commit.completed`：`git.operation.registered` 表达已持久登记、仍需核对（source revision 1）；`git.operation.settled` 使用原事件修订和匹配的持久回执。`no_change` 在通用状态上是 succeeded，在 `deliveryOutcome` 中明确保留 no_change；不捏造新 commit。缺失/损坏回执不能制造成功节点。原业务恢复核对 HEAD/父提交/tree/意图并持久定版后，才能输出成功。
- `git.push.completed`：受控自动推送服务在每次实际写入之前分配独立 `pushAttemptId`，并在实际调用返回、远端确认且业务 push 回执落库后生成结果。不可变辅助回执复用 `attempt_notifications` 的 `git-push-observation:` 命名空间，与生命周期/验证回执分开。该表原有不可变触发器与同 Attempt/通知 ID 唯一约束仍生效。
- source.kind 为 `git_operation`，source.operationId 为 `<原 Git operationId>:push:<pushAttemptId>`，sequence 1/2/3 分别表示写入准入、返回结果、核对结果。相同持久事实重放得到相同 eventId；不同实际写入尝试身份不同。物理 rowid 只用于有界读取，不进入 eventId。
- 写入和读取均重核 Project、原 operation、Run、Feature、Attempt、Task、executionVersion、Batch 和 commit。Feature operation 的 Attempt 为空时，仅允许不可变 verificationRefs 唯一指向的同 Run 验证批次证明来源；引用缺失或多义时不选择最新 Attempt。控制 Run 不替换为最新 Run。

## 结果与时间

| 事实 | 观测 |
| --- | --- |
| auto_push=false 或授权在写入前拒绝 | 不生成成功 push，不访问 push 写入口 |
| 远端已匹配且没有实际写入 | no_change；不声称本次 push 已执行 |
| 实际 push 返回、远端匹配、持久业务回执成功 | succeeded |
| stopped 的明确认证/远端拒绝 | failed（命令结果）；业务 delivery 继续保留原 unknown 语义，不能据此放行 |
| 副作用可能完成但回执写入失败、远端未确认或停止不确定 | reconcile_required / pending_reconciliation |
| 原恢复路径重新读取远端并成功落回执 | 相同尝试的 reconciled succeeded；不重复 push |

写入前的 started 回执只证明准入和尝试身份，无法证明命令已启动，因此不携带开始时间。finished 回执记录真实 `driver.pushCommit` 调用前后的时间，排除辅助回执写入、退避及远端读取的时间。停止不确定时没有可靠结束边界，耗时保持未知；重启核对也不把 `git_pushes.created_at` 或本次恢复耗时当作原始 push 耗时。提交耗时来自匹配操作的原始命令回执；未知时不混入 Attempt 总耗时。

## 输出与故障隔离

辅助回执存储失败、同步/异步 sink 失败都不会更改业务返回、授权或重试预算，不触发新的 Git I/O。辅助事务在业务事务之外；观察器在连接有未提交事务时延后读取。成功输出还必须核对 `git_pushes.status=succeeded`，不能把临时远端观察、单纯 driver 返回或待核对行当作完成。

读取每页最多 256 条，超限记录 gap 并续读；观察器重建从现存辅助回执有界重放，消费者按 eventId 去重。完成回执存在时不重复输出该尝试的准入摘要。当前进程缓存仍有 2048 项上限。辅助回执完全丢失、无可靠来源的旧操作、源表被删除或日志失败可能造成缺口；本机制是 best effort 诊断，不能据此承诺完整审计或 exactly-once。

只有受控结果、身份、commit SHA 和有限错误码进入新节点。不包含 remote 名称/URL、凭据、Git 原始错误、diff 或代码正文。任意异常的原因映射为 `git_push_unconfirmed`。旧调试诊断仍走现有脱敏边界，新的 push failure 不传递原始异常对象。

## 验证范围

Task 索引：`test/index/phases/P09/features/P09-2/tasks/F-006.json`。本地替身覆盖 push 关闭/授权、no_change、实际起止、重试身份、明确失败、回执丢失、核对后成功、同步/异步观测故障；替身进度读取器覆盖回放身份、错误来源、成功回执门槛和输出故障。较广恢复/历史回归由 Nezha 独立执行。

Phase 必需索引：`test/index/phases/P09/features/P09-2/f006-phase-integration.json`。新增 `p09-2-push-receipt-phase.test.ts` 使用真实临时 Git/本地 bare remote、脚本化回执失败、SQLite 文件重开与生产观察器验证一次写入及回放；最小事实表不替代全迁移/完整 Core 的真实矩阵。原受控 commit、回执恢复、Task push 重启恢复和工作区清理场景继续保留。该 Phase 范围本轮 **not_run**；不是场景未实现，也不是阶段通过。

本轮实际日志、类型/边界检查和提交身份记录在 Harness `verifications/F-006/runtime-logs` 与 `progress.md`，交付声明由本次 invocation 提交，独立 Verifier 决定任务验收。
