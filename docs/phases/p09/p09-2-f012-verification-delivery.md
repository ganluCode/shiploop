# P09-2 Run 链路交付与候选验收范围

本清单依据本 Feature 实际变更、已有索引及调用链整理；未发现独立 P09 Phase 影响计划，因此是**候选范围**，须由阶段负责人结合最终 diff 审阅补充，不能以“无影响”免测。F-004 原受信选择在 Harness 工作区，现原样登记到仓库。Feature 索引 `test/index/phases/P09/features/P09-2/feature.json` 绑定 F-001～F-012；受信配置为 `task_union`，对相同文件或 case 去重后执行，保留各 Task 原范围（包括 F-009 内重复引用）。F-012 只验证范围契约，不作为重跑全量的 Task。

## 需求到场景

| 节点或需求 | Task 局部索引 | Phase 必需证据 |
| --- | --- | --- |
| run.started、execution.preflight.completed、task.claimed | F-002、F-003 | F-010 `push-enabled`、`preflight-rejected`；F-011 `recovery-pause-resume` |
| session.started、session.finished | F-004 | F-010 `push-enabled`；F-011 `recovery-new-attempt`、`recovery-late-result` |
| verification.started、verification.finished | F-005 | F-005 集成索引；F-010 `verification-failed`、`manual-gate` |
| git.commit.completed、git.push.completed | F-006 | F-006 集成索引；F-010 `push-enabled`、`push-disabled`、`no-change`；F-011 `recovery-git-receipt` |
| feature.closeout.completed | F-007 | F-007 集成索引；F-011 `recovery-finalization-only` |
| notification.delivered | F-008 | F-010 `push-enabled`；F-011 `restart-notification-receipt`、`recovery-notification-missing` |
| 查询、去重和缺口 | F-001、F-002、F-009 | F-002 Phase 索引、F-010 全部六场景、F-011 重启与故障 |
| 故障、暂停、恢复、重试、重复、重启 | F-003、F-005～F-011 | F-011 全部 18 场景：五种辅助写入故障、Recorder 强审计负例、三个重启窗口、六类恢复/不确定回执与迟到结果，以及三个并发/串行场景 |

F-010 六个独立文件各含 debug 关闭/开启变体；F-011 详细场景与采集、拒绝、清理条件分别见 [F-010](p09-2-f010-run-phase-scenarios.md) 和 [F-011](p09-2-f011-resilience-phase-scenarios.md)。同一 Run 的 Task 串行，后继等待全部 DAG 前置 passed；不同 Feature/Run 允许在明确授权下并发，须验证真实重叠、故障隔离和 Git 公共锁。不得要求同 Run Task 并发。

## 按调用链核对的候选范围

| 影响面 | 执行或核对的范围 |
| --- | --- |
| 公共日志/事件契约 | F-001/F-002 索引的 structured-log、run-observation、projection 和 progress；P09-1 Feature 及其 Phase 日志范围继续保留 |
| 执行/Session/恢复 | F-003/F-004 的预检、认领、暂停和 Runtime 测试；F-002 Phase 索引；F-011 暂停、重试、新 Attempt、迟到和重启 |
| 验证 | F-005 索引及 `f005-phase-integration.json` 的审批、批次存储、恢复、Feature 和 finalization 检查 |
| Git/worktree、锁和资源 | F-006 及 `f006-phase-integration.json` 中受控提交、推送、回执恢复、worktree 清理；F-011 两 Feature 竞争、失败隔离；工作资源续租变化也须核对竞争/恢复，不因只增加观测而免测 |
| 收尾 | F-007 及 `f007-phase-integration.json` 的持久收尾、租约、恢复、仅收尾和清理 |
| 通知 | F-008 的投递 worker 与事件投影；F-011 持久回执前后故障及重启 |
| Host 查询 | F-009 的 Host/Client、CLI、授权、分页与只读查询；F-010 真实 Host/SQLite/Git/CLI 对照 |

Phase 还须审阅最终 diff 中 SQLite schema/迁移、锁/资源、进程监督与 Git 基础实现；若有变化，追加对应迁移升级/回滚/约束、竞争和恢复、停止核验及 Git/worktree 故障回归。以 F-001 提交前的 `d8ff8a88^` 至 F-011 HEAD 对照，未见迁移文件变更；实际存在续租和 Git 提交核对改动，不据此免除竞争与恢复。`f012-phase-regression.json` 登记资源续租、资源竞争、启动恢复、执行槽位及 Git/worktree 负例，均为候选未运行。按 `phase-integration.json`、`f005-phase-integration.json`、`f006-phase-integration.json`、`f007-phase-integration.json`、`f010-phase-integration.json`、`f011-phase-integration.json`、`f012-phase-regression.json` 执行并与 Feature 范围去重；保留 P09-1 阶段范围和受影响基础回归。去重不消除各需求对应的证据绑定。真实集成需要 macOS、固定 Node、锁定依赖、干净受测提交与 Host 原生锁，前置及证据规则见两份场景交接。

## 独立状态（本次 F-012）

- 代码/索引交付：本次提交及 Nezha 独立复验后另行确认；不等同验收。
- F-012 局部索引守护：实际执行结果和日志见 Harness `verifications/F-012/runtime-logs/`。
- Feature `task_union`、必要类型/构建：由受信配置和独立验证决定，当前本次未执行，`not_run`；不假定等于全仓，也不擅自关闭。
- Phase 真实集成、受影响回归、负责人签署：`not_run` / pending。F-010 和 F-011 的资产存在、合成证据检查或编排报告不构成真实 Phase 通过。全仓历史回归未经显式授权为 `not_run`。
