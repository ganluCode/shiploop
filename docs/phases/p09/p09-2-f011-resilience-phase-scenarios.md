# P09-2 F-011：故障、重启、恢复和并发 Phase 场景

本次交付测试资产和离线证据判定。18 个真实场景均为 **not_run**，局部测试不证明真实 Host 场景通过。存在一项需要负责人确认的规格边界，F-011 不能声明完成或放行 F-012。

## 场景与执行范围

| 分组 | 场景 | 实际边界与必需证据 |
| --- | --- | --- |
| 故障 | `fault-none`、`fault-node-write`、`fault-serialization`、`fault-cursor`、`fault-close` | 真实临时 Host 的 production progress writer：写节点、序列化 detached record、rename cursor、关闭写入 fd。每个辅助故障入口先在独立项目执行无故障基线，再比较 Task/Run/Attempt、预算、锁占用、代码树与实际 commit。故障回执与缺节点/诊断缺口均须可核验。 |
| 强审计负例 | `fault-recorder-required` | 复用实际 Recorder 制品发布口故障，要求阻断 Task/Run 成功、无成功 Git 交付；不能把辅助日志容错扩展为 Recorder 降级。 |
| 重启 | `restart-before-node`、`restart-before-cursor`、`restart-notification-receipt` | 在 Run 业务提交后的节点写入前、节点已写但 cursor rename 前、终态通知结果持久化后的观测 cursor 前同步 SIGSTOP；父进程从独立故障标记确认边界，以持有的真实子进程句柄 SIGKILL 并核验 exit，再启动新的真实 Host。核对逻辑 ID/源水位、重复源可辨识、原 Run/Attempt/Session 归属及 Runtime/检查/commit/push/已确认通知不重复。 |
| 恢复 | `recovery-pause-resume`、`recovery-new-attempt`、`recovery-finalization-only` | 经真实 CLI 登记暂停/恢复/显式重试及仅收尾；新 Attempt 必须增加 executionVersion，历史 Attempt 保持原归属。仅收尾使用真实 Feature 检查进程失败标记，修复标记后经 retry-final 继续，不允许新增 Runtime/编码 Attempt。 |
| 不确定回执/迟到 | `recovery-git-receipt`、`recovery-notification-missing`、`recovery-late-result` | 临时 SQLite trigger 阻断真实 Git 成功回执写入，独立检查真实 HEAD 已变化和占用保留；真实通知 store 拒绝一次结果持久化；新 Attempt 就绪后向真实 lifecycle 入口投递旧身份结果，要求 ignored 且业务副作用不变。日志补采不执行业务重试。 |
| 并发 | `concurrency-feature-runs`、`concurrency-feature-failure` | 只在本次隔离项目显式授权 maxConcurrentWorks=2；两个真实 adapter.start 到达 ready 且都未 release 作为重叠证据。在真实 Git 公共锁持有后再放行另一 Runtime，检查 contender 等待及持有/释放顺序；失败变体核验一侧失败不改变另一侧成功和节点归属。 |
| 规格冲突 | `concurrency-independent-tasks` | 三 Task：两个独立节点和一个依赖二者的后继。现有生产调度器仍串行同 Run Task；场景保存真实串行/依赖等待证据并以 `same_run_task_overlap_not_supported` 失败，不能制造重叠证明。 |

每个入口独占临时 Git 仓库、SQLite、Host 子进程、数据根和本地 bare remote。Runtime 为确定性 FakeRuntime，通知只用本地渠道，不请求真实模型或外部消息服务。Git commit/push 是实际临时仓库及本地 bare remote 操作。

Task 索引：`test/index/phases/P09/features/P09-2/tasks/F-011.json`。仅运行故障计划、真实 writer 的局部边界契约、证据判定、进程清理判定及直接夹具回归。局部 writer 测试涉及临时文件，因此标为 integration；不借类型标签隐藏执行。

Phase 必需索引：`test/index/phases/P09/features/P09-2/f011-phase-integration.json`。18 个独立测试文件按四组命名，均保留 integration。没有删除或替换 F-002/F-005/F-006/F-007/F-010 的既有 Phase 索引。逐文件串行执行，每文件至多一个目标场景及一个必要基线，测试预算 390 秒，不创建后台测试进程或递归运行门禁。

Phase 需要干净受测 commit、macOS、Node 22.19.0、锁定依赖和本工作树原生 Host 写入锁。缺少 `packages/host/dist/native/writer-lock.node` 时应先按现有说明运行 `node scripts/build-host-lock.ts`；本 Task 未执行真实 Host 场景，也未构建该前置。可在负责人发起 Phase 后点名某个文件，例如：

```bash
node scripts/run-tests.ts test/modules/diagnostics/p09-2-resilience-restart-before-cursor-phase.test.ts
```

## 证据与清理

`resilience-scenarios.ts` 复用既有受管进程和资源清理。所有等待读取实际 ready、故障文件、SQLite 状态或锁竞争事件，轮询间隔不作为重叠/停止证明。finally 关闭本次 Host/CLI，检查真实退出事件、进程树扫描与后代状态；未确认时保留资源且失败。

每个场景保存 `capture-sqlite.json`、`capture-git.json`、`capture-process.json`、`capture-observations.json`、`capture-assertions.json`，以及原夹具 `evidence.json` / `cleanup.json`。封套绑定 schema、场景、commit、类别和 SHA-256。SQLite 快照包含执行代次/归属及预算，Git 快照包含实际 HEAD、代码树、状态、提交计数和持久 push 记录；观测制品保留源事件 ID、水位与节点，跨来源不推定全局顺序。

`assessResilience` 重读实际制品，核对独立 SQLite/Git 捕获、日志字节中的源身份、预算、同源重放、并发屏障和进程退出。篡改后重算哈希不能修复矛盾事实；缺失文件、错误身份、未知 owner、缺少退出/扫描、资源未清理均返回 inconclusive。超时/失败为 fail，缺报告/未执行为 not_run。`scenario-result.json` 和组内 `result.json` 固定不签署 Phase。

## 需要负责人确认的边界

当前任务第 4 条要求“同 Run 独立 Task”重叠；当前生产 `packages/core/src/application/work-scheduler.ts` 的 runScan 明确只并发不同 Feature，注释为“同一 Feature 仍只有一个活动 Run，worker 只会并发不同 Feature”。`F-011` 的实施约束又要求“仅创建观测相关故障窗口，不重建通用恢复/并发引擎”。

需要负责人决定：同 Run 的要求是否采用现有受支持的串行独立分支/依赖等待证据，或者另立明确工作范围扩展 Task 并发引擎。当前保留必需场景、失败门槛和正式 blocked 声明，不由 Runtime 改写需求或调度机制；18 项 Phase 的 not_run 本身不是该契约阻塞的理由。
