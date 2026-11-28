# P09-2 F-007：Feature 收尾观测

收尾节点来自持久收尾结果。Task passed、验证 passed、Runtime completed 和 `feature.finalized` 的孤立事件都不能自动证明普通收尾台账已完成。

普通收尾由 `createFeatureCloseoutCoordinator.onResult` 在持久终态之后提交辅助观察。`feature-closeout-observation:<runId>:<revision>` 复用既有不可变 `attempt_notifications` 日志的独立命名空间；相同台账版本只保留第一次回执时间。成功需要验证和 Git 引用。现有租约、审批、修复预算、停止核验与工作区保留政策不变。

仅最终阶段重试走生产 `assembleFinalization` → `createFinalizationCompletionService`。结果回调只观察已返回的业务结果，不调用 planner、Verifier、Git 或 Runtime。辅助写入失败、异步拒绝、观察者不返回或试图修改冻结结果，都不能改变返回结果、结算或资源释放。未进入完成服务的租约等待不会制造终态回执。

`finalization-closeout-observation:<controlRunId>:<revision>:<result>` 冻结控制 Run、历史 Attempt/Run、执行版本、Feature、Batch 和可用验证/Git 引用。成功与 no_change/already_completed 统一为 completed，要求对应控制 Run 的持久 `feature.finalized` 事件、succeeded delivery、通过的 Feature 验证和已成功/no_change 的受控 Git operation。事件的原始时间与序号作为成功来源，不能用回放时间代替。终态 Run 重复进入时保留原结果回执，不追加一个遮蔽它的 control_interrupted 回执。

历史编码 Attempt、Git operation 和验证批次仍属于原始 Run；控制 Run 单独关联。读取端按冻结 scope、计划摘要、历史 Run/Attempt 归属、验证引用及事件归属重核，不按最新 Run/Attempt 回查，也不使用今天的 Feature/Task 状态重写历史。若证据缺失、摘要损坏或关联不符，记录 gap 并拒绝成功投影。完全缺失的辅助回执不补造成功；这不是业务审计或接受任务的依据。

| 业务收尾结果 | 节点 status | nextAction |
| --- | --- | --- |
| completed（含有确切事实的 no_change/已完成重放） | succeeded | none |
| awaiting_approval | waiting_manual | review_approval |
| awaiting_resume | waiting_manual | request_resume |
| reconcile_required，或 deliveryStatus=pending | pending_reconciliation | reconcile |
| commit_failed | failed | request_retry |
| verification_required | failed | request_retry |
| budget_exhausted | failed | review_budget |
| invalidated | failed | inspect_failure |
| control_interrupted | pending_reconciliation | reconcile |

节点补充受控的 `closeoutStatus` 和 `deliveryStatus`，与 nextAction 一同保存在安全日志结果摘要。已验证代码成果和交付状态是独立判断；观测不会据此创建新 Attempt、重跑检查、自动清除人工阻塞或改变 workspace 清理决定。

Task 索引为 `test/index/phases/P09/features/P09-2/tasks/F-007.json`，保留已有回归并补充仅收尾服务、投影和回执身份替身测试。本地只执行当前行为的聚焦测试；较广回归由 Nezha 独立执行。

Phase 必需补充索引为 `test/index/phases/P09/features/P09-2/f007-phase-integration.json`：包含真实 SQLite 持久回执/重开/读取只读场景、真实受控 Git finalization、普通收尾恢复、默认装配及 worktree 清理。此索引需要在 P09-2 场景/Phase 验收中显式纳入；本次 Runtime 不执行 Phase、不签署阶段通过、不调用模型，也不重启生产 Host。
