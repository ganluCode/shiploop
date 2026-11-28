# P09-2 F-005 验证节点交接

本 Task 在既有批次、检查执行器、Task 结算及 Feature 审批路径上补充观测。节点只描述验证步骤，不授予 Task/Feature 通过，也不解除人工阻塞。

## 事实与身份

- Node 验证执行器先提交 VerificationBatch，再保存 `started` 观测回执；批次定版成功之后保存 `finished` 回执。未配置、空计划、启动前取消或已到 deadline 时开始时间为 null，不生成 started。零测试的合法协议报告映射 empty，不能仅凭退出码 0 判通过。
- 回执复用 `attempt_notifications` 不可变日志，使用 `verification-observation:<batchId>:<phase>` 专用内部命名空间。它与 Runtime 生命周期命令回执分离，不被当作执行通知消费。没有修改历史迁移或新增业务状态机。
- 回执包含确切批次、批次修订、发生时间、范围、历史 Run/Attempt 锚点、控制 Run、受控结果和错误码。不得包含 argv、工作区路径、环境正文或原始错误。
- `verification_batch` 来源 operationId 恒为批次 ID。开始水位为 1，完成水位为定版修订；批准等待使用该修订之后的独立回执水位。同一回执重放 eventId 不变，新批次 ID 可区分。水位只在同一批次内比较。
- 最终重试仍按旧协议把验证批次绑定历史 Attempt/Run；`environmentSummary.verificationControlRunId` 冻结真正的最终重试 Run。只读采集重核历史 Attempt、控制 Run 的项目/Feature、批次及回执摘要，不把结果再附到旧 Run 或“最新 Run”。

## 结果与门禁

| 事实 | 节点状态 / 下一步 |
| --- | --- |
| 机器检查 passed | succeeded / wait；不代表业务通过 |
| failed / error | failed / inspect_failure |
| timeout / 父 deadline | failed / verification_timeout |
| 已确认的取消结果 | cancelled / request_resume |
| 停止未确认 | pending_reconciliation / reconcile |
| 空检查、零测试 | pending_reconciliation / verification_empty / review_configuration |
| 计划未就绪 | pending_reconciliation / verification_not_configured / review_configuration |
| 已有 Task 结算或 Feature 收尾明确等待批准 | 独立 approval 回执，waiting_manual / review_approval |
| 预启动缺配置、没有真实批次 | 保留 Run 的配置处理提示，不制造批次 started/finished |

人工等待回执只在原有服务返回等待事实后产生。机器结果和批准等待分别保留，重复读取不会清空返工额度或运行检查。finalization-only Run 的 `approval_*` 暂停也显示 review_approval。

## 故障与恢复边界

观测回执保存和输出为 best effort，位于业务事务成功之后；故障不回滚业务结果，不重跑验证、Runtime 或 Git。读取只接受有效摘要、匹配身份及真实批次时间。历史 started 不作为本次启动输出，历史完成以 recovered 重放。

回执缺失不能恢复当时未记录的取消/审批原因。旧批次只读取其真实持久时间、状态和 timeout，不根据当前 Run 的 reason 重写旧结果。采集不承诺完整审计；日志或回执丢失不能用于证明执行未发生。业务数据库与原有审批、预算和停止证据始终是权威。

## 验证范围

Task 索引：`test/index/phases/P09/features/P09-2/tasks/F-005.json`。本地运行聚焦的投影、受控执行器、替身存储与采集端测试，并做类型/边界检查；既有审批、恢复和存储回归交 Nezha 独立复验，实际命令与日志见 Harness progress.md。

Phase 必需索引：`test/index/phases/P09/features/P09-2/f005-phase-integration.json`。保留真实检查子进程、SQLite 批次/回执、观察器重建、Task 恢复及 finalization-only 执行/收尾验证；新增 `p09-2-verification-receipt-phase.test.ts` 核对真实 SQLite 回执幂等、身份拒绝、累计预算不变和恢复 eventId。Phase 场景本次 not_run，不能作为阶段验收通过证明。未调用真实模型、访问生产 SQLite、重启生产 Host 或 push。
