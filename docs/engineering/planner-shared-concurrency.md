# Planner 与编码共享并发容量

项目当前有效配置 `policies.executionLimits.maxConcurrentWorks` 是 Planner 与编码的总容量。
例如配置 5 时，可以运行 5 个 Planner，或 2 个 Planner 加 3 个编码执行。
编码 Batch 仍受其批准快照中的并发上限约束；每个 Feature 内仍串行执行 Task。
未配置项目/全局容量时，兼容原 Batch 批准容量（无快照则为 1）。

不同 Feature 的 Planner 可以独立入队，不要求其编码 DAG 前置 Feature 已完成。
同 Feature 的活动 Run、未结算规划上下文、停止不确定状态仍阻止重复规划。
每个 Planner 保留独立 Batch、预算、候选和冻结输入；本次不合并这些记录。

认领时在同一个 SQLite 短事务中读取有效配置、取得派发归属、Feature 资源和执行槽位。
Planner 与编码使用同一执行槽位表，held 和 quarantined 均占容量。
满额只排队，不创建新 Attempt 或消耗启动额度；释放后由后续调度扫描补位。
重复扫描已认领的 Planner 不重新准备输入、不覆盖正常 Run 原因。
降低配置容量不会终止已有执行，但阻止新增占位，直到总占用低于新容量。

同 Feature 的工作区仍排他；规划清理也持有该 Feature 的工作区资源，避免与新规划竞争。
跨项目工作区互斥、基线/Git 公共元数据保护、隔离及停止证据要求保持有效。
现有显式 `planning_exclusive` 资源声明继续生效，默认 Planner 不再申请项目级规划排他资源。

迁移 v88 只替换活动 Phase Batch 唯一索引：规划 Batch 可并存，编码 Batch 保留原唯一约束。
旧记录、预算、Attempt 和 Session 均保留。升级继续创建已验证的 SQLite 回滚快照，
这条索引迁移不复制制品正文。源码构建不会升级当前运行的生产 Host；部署时才执行正式升级。
