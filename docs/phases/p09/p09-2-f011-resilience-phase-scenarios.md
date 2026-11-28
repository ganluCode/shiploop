# P09-2 F-011：故障、重启、恢复和并发 Phase 场景

本次交付测试资产和离线证据判定。负责人已于 2026-11-28 确认“还是只支持 Feature 并发”，本次返工按该决策统一场景与判定规则。18 个真实场景均为 **not_run**，局部测试不证明真实 Host 场景通过，也不签署 Phase。

## 场景与执行范围

| 分组 | 场景 | 实际边界与必需证据 |
| --- | --- | --- |
| 故障 | `fault-none`、`fault-node-write`、`fault-serialization`、`fault-cursor`、`fault-close` | 真实临时 Host 的 production progress writer：写节点、序列化 detached record、rename cursor、关闭写入 fd。每个辅助故障入口先在独立项目执行无故障基线，再比较 Task/Run/Attempt、预算、锁占用、代码树与实际 commit。故障回执与缺节点/诊断缺口均须可核验。 |
| 强审计负例 | `fault-recorder-required` | 复用实际 Recorder 制品发布口故障，要求阻断 Task/Run 成功、无成功 Git 交付；不能把辅助日志容错扩展为 Recorder 降级。 |
| 重启 | `restart-before-node`、`restart-before-cursor`、`restart-notification-receipt` | 在 Run 业务提交后的节点写入前、节点已写但 cursor rename 前、终态通知结果持久化后的观测 cursor 前同步 SIGSTOP；父进程从独立故障标记确认边界，以持有的真实子进程句柄 SIGKILL 并核验 exit，再启动新的真实 Host。核对逻辑 ID/源水位、重复源可辨识、原 Run/Attempt/Session 归属及 Runtime/检查/commit/push/已确认通知不重复。 |
| 恢复 | `recovery-pause-resume`、`recovery-new-attempt`、`recovery-finalization-only` | 经真实 CLI 登记暂停/恢复/显式重试及仅收尾；新 Attempt 必须增加 executionVersion，历史 Attempt 保持原归属。仅收尾使用真实 Feature 检查进程失败标记，修复标记后经 retry-final 继续，不允许新增 Runtime/编码 Attempt。 |
| 不确定回执/迟到 | `recovery-git-receipt`、`recovery-notification-missing`、`recovery-late-result` | 临时 SQLite trigger 阻断真实 Git 成功回执写入，独立检查真实 HEAD 已变化和占用保留；真实通知 store 拒绝一次结果持久化；新 Attempt 就绪后向真实 lifecycle 入口投递旧身份结果，要求 ignored 且业务副作用不变。日志补采不执行业务重试。 |
| 并发 | `concurrency-feature-runs`、`concurrency-feature-failure` | 只在本次隔离项目显式授权 maxConcurrentWorks=2；两个真实 adapter.start 到达 ready 且都未 release 作为重叠证据。在真实 Git 公共锁持有后再放行另一 Runtime，检查 contender 等待及持有/释放顺序；失败变体核验一侧失败不改变另一侧成功和节点归属。 |
| 同 Run 串行与 DAG 等待 | `concurrency-independent-tasks` | 保留历史场景 ID。两个独立 Task 与一个依赖二者的后继在同一 Run 串行执行；每个真实 adapter.start 到达 ready 后、父进程 release 前采集 SQLite。ready/released/stopped 顺序必须完整且停止已确认，前一 Task passed 后才出现下一 Attempt，后继 ready 时两个前置均已 passed。核对持久依赖边、原 Run/Feature/Attempt/Session、执行代次与各 Task 的 Git 成功回执；不再要求同 Run Task 重叠。 |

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

`assessResilience` 重读实际制品，核对独立 SQLite/Git 捕获、日志字节中的源身份、预算、同源重放、并发屏障和进程退出。同 Run 场景还重核三个 ready 快照、持久 DAG 两条依赖边、Runtime ready/release/confirmed-stop 顺序、各 Task 的 Git 回执、独立 Session 停止/记录水位及累计 Attempt/Runtime 启动预算；Feature 场景仍要求双 Feature/Run 重叠、失败隔离和共享 Git 锁互斥。篡改后重算哈希不能修复矛盾事实；缺失文件、错误身份、未知 owner、缺少退出/扫描、资源未清理均返回 inconclusive。超时/失败为 fail，缺报告/未执行为 not_run。`scenario-result.json` 和组内 `result.json` 固定不签署 Phase。

## 已确认边界与 F-012 交接

本次依据 Harness `input/2026-11-28-recovery-f011.md` 执行负责人批准的规格调整：只支持不同 Feature 并发，同一 Run Task 串行并等待 DAG 前置通过。场景目录明确登记 `serial-tasks` / `parallel-features` 两种边界；`concurrency-independent-tasks` 保留原 ID、文件路径和必需 integration 索引。该场景独立验证连续串行执行，暂停/恢复仍由 `recovery-pause-resume` 验证。

局部证据判定测试覆盖合法串行/DAG 证据，以及 Runtime 重叠、缺 release、停止未确认、跨 Run 归属、提前认领、前置未通过、缺依赖边、缺 ready 快照、终态未通过、未释放 gate、重复启动、缺 Git 回执、缺 Session、执行代次漂移和预算不匹配的拒绝。局部使用合成制品检验判定器；真实 Host/SQLite/Git 场景仍需 Phase 独立执行。

F-012 汇总时必须沿用上述边界，登记全部 18 个必需场景及真实执行状态，不再把同 Run Task 重叠作为验收门槛。生产调度器、并发默认值和授权机制未改动。该决策解决原规格冲突，不表示负责人已确认测试通过，也不替代 Nezha 独立验证。

历史提交 `35033d16b39a5ee314331008ecec36c6332be4f7`、首次 blocked 报告、Session、独立验证及原始日志全部保留；其“同 Run 重叠不受支持”的阻塞记录是当时事实。本次通过正式 `nezha task report` 声明资产交付，不直接修改官方 Task/Feature 元数据或删除历史人工阻塞记录。
