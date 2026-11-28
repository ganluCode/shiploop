# Run / Verification PoC 契约

本模块是 Core 内部契约入口 `index.ts`，不依赖 SQLite schema 或 XState。`contract.ts` 定义词汇和受信事实端口；`compatibility.ts` 只读解释持久事实；`rejections.ts` 冻结错误映射。映射结果恒为 `persistentWrite: false`，`mapped` 不是授权，`businessAllowed` 也不是写入许可。实际状态转换、事务适配及接线分别属于 F-002～F-009，不在 F-001 启用 PoC 或改动现有执行路径。

## 事实与决策边界

业务命令提供事件意图及实体身份，不提供预算、授权、租约、审批或停止结论。观测事件、日志恢复和重放都不是转换指令。受信 Core 适配器通过 `TrustedFactsReader` 从当前已提交记录及现有门禁服务构造 `TrustedSnapshot`，不能把 CLI payload 断言为受信快照。TypeScript 类型只是内部依赖约束，不是认证机制；本模块不导出面向调用者的快照工厂或命令注册项。

事实绑定 project/feature/batch/run、Run revision、Attempt/executionVersion、owner/hostInstanceId、VerificationBatch/revision、代码/政策/环境摘要和证据引用。门禁结果绑定 checkedRevision、有效期和证据引用；false、unknown、缺失、身份漂移或过期均不能放行。模型不重算预算、不重置计数、不延长 deadline、不发起 Git 或进程操作。提交端必须在既有短事务内重新读取、求值并验证来源状态、revision 和目标，再调用既有 CAS 原语。命令去重仍先于业务转换；事务回滚不得发布成功或唤醒。

`ModelDecision` 区分 allowed 的 source/target/受控下一步和 rejected 的稳定 reason/none；下一步只是意图，由既有服务执行，不是 actor 自行执行。Host 的 shutdownSafe 只授权既有安全排空，不证明 Run 成功、停止或资源已可释放。

## Run 兼容映射

| 持久状态 | 模型状态 | 附加条件 |
| --- | --- | --- |
| queued | queued | 当前预检阶段可投影为 preflight |
| running | running | 不推断 Runtime 成功 |
| pausing | pausing | 保留活动边界收口阶段 |
| paused | paused | 不等于停止确认 |
| cancelling | stopping | 仅停止意图，不释放占用 |
| cancelled | stopped | 同 Run 的停止 operation 为 stopped、stopConfirmed=true，存在停止证据及检查时刻，记录结算及资源释放资格均已确认 |
| succeeded | completed | 仅兼容名称变化 |
| failed | failed | 保留历史终态 |
| interrupted | interrupted | 保留隔离与恢复信息，即使存在停止证据也不折叠 |
| 无 Run | preflight | 仅本次预检阶段；runId/persistedStatus=null，不创建 Run 或持久状态 |

未知、缺失、矛盾事实返回 `model_facts_unknown`、`model_facts_missing`、`model_facts_conflict`，不猜测状态、不改写原始行，也不将快照附加到错误。preflight 仅可覆盖 queued 或创建前阶段，不能覆盖活动或历史终态。

停止请求接受、进程停止确认、记录/检查结算、资源释放资格分别表达。stop operation 的 stopping/stopped/uncertain 与 Run 枚举独立；cancelled 缺少确认时拒绝投影为 stopped。cancelling/interrupted 保持原保守状态。

## Verification 兼容映射

Verification 是检查与审批流程，不能写入 `verification_batches` 替换其枚举。`batchStatus` 原样保留 running/passed/failed/error/inconclusive，`machinePassed` 和 `businessAllowed` 分别输出。无批次且无历史机器结果才是 pending；尚未读取批次不能被解释为 pending。

| 机器/批次事实 | 流程投影 |
| --- | --- |
| running | running；不能携带已完成聚合结果 |
| passed + 当前有效证据 + 当前批准允许 | passed；机器通过与业务允许分开记录 |
| 当前审批/人工阻塞要求等待 | manual_approval_required；原机器结果仍保留 |
| failed + 既有 code_failure 分类 + 当前返工授权及预算有效 | repair_required；不创建新 Attempt |
| failed + 非代码失败或返工未授权/额度不足 | failed；不自动消耗代码返工次数 |
| error / inconclusive | 保留对应批次与机器结果；不自动转成代码修复 |

聚合器及现有证据检查仍负责空检查、零测试、not_run、Runtime 非正常结束、摘要和政策/环境漂移等判断。映射层检查聚合 status/machinePassed/category/diagnostic 与批次和分类一致；无效证据拒绝，unknown 不放行。人工阻塞优先于自动返工；它不能覆盖或擦除原 error/inconclusive 事实。

## 命令与事件

| 语义事件 | 既有 operation | 受控含义 |
| --- | --- | --- |
| resume | execution.resume | 复用已有非终态 Run，按现有 coding/final_verification/approval 路径继续；planning 委托旧路径 |
| retry-final | execution.retryFinal | 明确 historicalRunId，创建关联历史终态的新 finalization-only Run，消费原 FinalizationRetryScope；旧 Run 不重开，codingTaskIds=[]、runtimeStarts=0、newAttempts=0 |
| retry-verification | execution.resume | 既有 verification recovery；是否补结算、复用或建立新批次由现有恢复服务决定，旧终态批次不可变 |
| continue-passed | task.verification.continue | 人工批准后仅复用当前有效 passed 证据继续放行，须重核批次、executionVersion、observationDigest 和代码/环境身份，不重新执行检查 |
| pause / pause-boundary | execution.pause / 内部收口 | 提交暂停意图；活动边界完成前保留 pausing |
| stop / stop-observed | execution.cancel / 内部停止观察 | 先提交取消意图，再由现有停止端口处理及确认 |
| graceful-shutdown | host.stop / 现有信号入口 | 排空意图，不自行改变 Run 终态 |

dispatch、complete、fail、recover、验证 start/finish 是业务服务及提交事实构造的内部事件。finish 必须绑定验证批次与 executionVersion，不能使用观测日志完成写入。不新增 Run CLI 命令；Git Integration 的 `resolution.retryVerification` 不在 PoC 内。

## 稳定拒绝与优先级

| 来源 | code | operation | 公开字段 |
| --- | --- | --- | --- |
| EXECUTION_RESUME_REJECTED_REASONS 全部成员 | conflict | execution.resume | details.reason 原值 |
| FINALIZATION_RETRY_REJECTED_REASONS 全部成员 | conflict | execution.retryFinal | details.reason 原值 |
| stale_revision | conflict | execution.pause / execution.cancel | details.reason |
| CONTINUE_REJECTION_CODES 的现有继续拒绝 | conflict；settlement_reason_corrupt 为 corrupt_state | task.verification.continue | details.reason 原值 |
| lifecycle_starting | not_ready（Host 类别） | host.stop | details.reason |
| stop_in_progress | resource_busy | host.stop | details.reasonCode |
| command_digest_conflict | conflict | host.stop | details.reason |
| quiesce_not_confirmed | resource_busy | host.stop | details.reasonCode |
| stop_teardown_unconfirmed | internal | host.stop | details.reason |
| 新增模型事实缺失/未知/冲突 | conflict | 当前 operation | details.reason 为三个 model_facts_* 有界值 |

Host 的 not_ready 不属于 Core PublicError，模块只导出 Host 映射数据，不导入 Host 或扩展 Core 错误枚举。PublicError 原样经过 mapToPublicError，HTTP 和退出码继续由既有传输层决定；模型不改变 wire 版本。`legacyRejection` 只转换白名单理由；未知文本退为 internal/model_facts_unknown，绝不回显。

拒绝选择顺序是：**既有业务服务选择的首个失败 → 模型一致性拒绝**。`selectRejection` 原样返回既有 PublicError（保留 code、operation、details 和身份），不对既有 reason 数组另行排序。prepare、submit 的检查顺序不同：例如 resume prepare 的预算检查先于计划/工作区检查，submit 的 revision 检查先于终态/取消/恢复检查；retryFinal prepare 先消费 planner 结果，submit 先核对 prepared/归属与历史 Run，再核对 Batch revision/占用/授权/预算。不得用一个全局 reasons 枚举顺序覆盖这些优先级。Host 仍按 lifecycle → 既有停止 operation 身份 → 同 ID 摘要/重放 → 排空/收尾处理。pause/cancel 的 already_terminal 仍是 completed no-op，不制造新的拒绝回执。

多个新增模型拒绝同时存在时稳定选择 conflict → unknown → missing；只输出 reason，不输出事实正文、路径、凭据或内部快照。现有授权、命令去重及预算等门禁无论 PoC 是否启用均须执行。

## 局部检查与后续范围

本 Task 的单元入口是 `test/modules/p09/f04/t001.test.ts`，使用真实导出的契约与兼容映射，不打开 SQLite、Host、Git 或进程。保留原适用回归：commands-contract、verification-store、verification-aggregate 测试；本次未改它们的实现，未扩大执行范围。

F-004～F-009 的真实 SQLite CAS、Git、进程/Host、暂停/恢复、收尾、验证/审批及跨层集成仍由后续任务交付、Core 在显式 Phase 检查执行；Node 22/24/26 矩阵也保留。当前 Task 单元通过不代表这些集成通过，未执行项均为 not_run。正式 Host 不重装、不停止、不重启；需要 Host 的后续测试须使用临时 dataRoot。
