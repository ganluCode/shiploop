# P09-12 F-016 执行链路交接、测试索引与 P09-13 分层验收候选

状态：本 Task 的文档、索引和局部检查候选；不是 Task/Feature/Phase 的验收结论，也不是发布或合并授权。

- 固定 requirements SHA-256：`81963e50e15dc975ecfa8329da3c51cfdcf6156a3a3788a07fb6c9547ac9bd93`。
- 工作区基线 HEAD：`f781f0e02d643cdefabf069861641b5d48ca28b0`；最终受测 commit SHA 由 Core 提交和独立验收冻结，本文不伪造未来提交身份。
- 本 Task 局部入口：`test/modules/p09/f12/t016.test.ts`，check key `p09-f12-t016`。
- 正式 Host 未被重装、停止或重启；本 Task 未连接正式数据根、未打开正式 SQLite/Git/Host、未调用真实模型或飞书。需要 Host 的未来执行必须使用 temporary dataRoot。

## 1. 三种 Runtime 的执行链路与完成语义

Pi、Codex、Claude 共用 Core 的 Run/Attempt/Session、预算、租约、DAG、验证、Git 和恢复事实；区别只在可信 Host 装配与原生 Adapter。完整入口、所有权和证据边界见 `docs/engineering/run-flow/harness-runtimes.md`。

关键入口：

| 阶段 | 真实入口 | 所有权边界 |
| --- | --- | --- |
| 默认装配 | `productionHarnessOptions`、`createProductionHarnessFactory`、`createStaticRuntimeRegistry` | Host 只接受代码注入的安装；缺 Codex/Claude 时保留 Pi，不按配置猜厂商路由 |
| Planner | `createPlanningDispatchPrepareService`、`startProductionPlanningBridge`、`createRuntimeExecutionService` | planning 专用输入/工作区/工具通道；Runtime completed 不等于候选批准或编码开始 |
| Task | `createExecutionService`、`createRuntimeSettlementService`、`assembleWorkTaskVerification`、`selectFrozenTaskChecks` | Core 掌握 DAG、预算、CAS、输入、冻结检查和停止；Adapter 不写业务状态 |
| Feature 修复 | `resolveFeatureAutoFixPolicy`、`createFeatureCloseoutCoordinator`、`executeFeatureRepair` | 仅按已批准策略/次数/父预算修复，修复后必须重新检查 |
| 并发集成 | `createWorkScheduler`、`createBatchFinalizationRuntime`、`createDeterministicIntegrationService`、`createIntegrationExecutionPlan` | 并发额度、Batch、worktree、资源、mergeOrder 和 SHA 绑定仍由既有 Controller 决定 |
| 停止/恢复 | `createExecutionStopControl`、`createHostStopController`、`createWorkStartupRecovery`、`createExecutionResumeService` | cancel accepted、结果终态、stopped confirmed 分开；显式 resume 才创建新 Attempt |
| 通知 | `deriveSessionStartNotification`、`createNotificationProjectionService`、`createNotificationDeliveryService`、`createNotificationRuntime` | 只从已提交 Session/持久 outbox 投影；通知失败不回滚业务，也不升级为交付成功 |

四种状态严格区分：

- **Runtime completed**：本次 Adapter 结果正常完成，仍必须确认停止、录制完整并通过独立 Task 检查。
- **Task passed**：冻结局部检查真实通过后的 Task DAG 状态，不证明 Feature 检查、提交、推送或人工批准。
- **Feature delivery**：Feature 检查、交付政策和受控 Git 操作完成后的交付事实，不证明 Phase 覆盖或合并 main。
- **人工批准**：计划批准、Feature 人工事项和 Phase 最终批准是不同对象；模型文本、CI 绿灯、Runtime completed 或提交成功都不能代签。

## 2. 测试索引与可选层

| 层 | 状态 | 真实入口 |
| --- | --- | --- |
| Task 局部 | executed | `test/modules/p09/f12/t016.test.ts`（check key `p09-f12-t016`） |
| Feature 配置并集 | not_run | `test/index/phases/P09/features/P09-12/feature.json`：F-001～F-016 的 16 个真实 Task 索引 |
| Feature 配置确认与工程检查 | not_run | `test/modules/runtime/task-model-hot-update.test.ts`、`test/modules/engineering/test-layout.test.ts`、`test/modules/engineering/test-stages.test.ts`、`test/modules/engineering/deterministic-test-harness.test.ts`；`npm run typecheck`、`npm run check:boundaries`、`npm run build` |
| Phase 真实资源 | not_run | `f012-phase-integration.json`、`f013-phase-integration.json`、`f014-phase-integration.json`、`f015-phase-integration.json` |
| CI 全仓 | not_run | `.github/workflows/release-ci.yml`、`.github/workflows/node-compatibility.yml`（含 macOS 与 Node 22/24/26） |

缺失或无效清单不会产生 passed：Task 验证继续使用既有 `verification.fullFallback` 受信回退；`scripts/test-stages.ts` 对畸形/未知分组抛错，未登记测试保守进入 heavy。本 Task 不新增报告聚合器或测试执行器。

## 3. F-012 至 F-015 Phase 必需清单

下表与 `test/index/phases/P09/features/P09-12/f016-handoff.json` 的 `phase_scenarios` 同源。所有行均为 `not_run`；测试和夹具路径必须存在，但存在不等于执行通过。

| 场景 | 触发条件 | 组件 | 正常结果 | 失败结果 | 测试/夹具引用 | 证据类别 |
| --- | --- | --- | --- | --- | --- | --- |
| `F12-PLANNING-ROUTES` | 公共命令 + 临时 Git/SQLite + loopback HostClient，三种离线规划路由提交候选并到批准屏障 | Core planning dispatch、HostClient、planning worktree、scripted Harness | 每路由一次真实请求、候选/回执可读、批准前编码零启动 | 未安装路由在模型前拒绝；错误 Run/缺失证据不得升级 | `test/phase/p09/harness-planning.test.ts`；`harness-integration/planning-phase.ts`、`planning/p05-1-f007-fixture.ts`、`query-host.ts` | sqlite-snapshot、git-refs、process-identity、artifact-sha256 |
| `F12-MAIN-CHAIN` | 真实 Host 子进程、两个依赖 Task、真实检查进程、bare remote、push-enabled/no-change | Host、HostClient、Core、SQLite、Git、bare remote、check process、notification | Task 实际写文件并过检查；commit/no_change、可选 push、Feature 验收/交付和通知回执 | 检查失败、HEAD/tree 漂移或交付回执缺失保持 failed | `test/phase/p09/harness-main-chain.test.ts`；`p09-2/run-phase-scenarios.ts`、`p03-8/delivery-vertical.ts`、`p07-4/notification-vertical-fixture.ts` | sqlite-snapshot、git-refs、process-identity、artifact-sha256、notification-delivery |
| `F12-CONFIG-FREEZE` | 活动 Session A 在真实配置屏障暂停，更新配置后放行，Task B 使用新策略 | Core、SQLite、temporary Git/worktree、scripted Harness、HostClient | A 输入/模型冻结，B 用新模型，单 Attempt、原 Batch 快照保留 | A 快照变化、重复启动或 Batch 漂移失败 | `test/phase/p09/harness-configuration.test.ts`；`harness-integration/configuration-phase.ts`、`p03-6/input-binding-fixture.ts` | sqlite-snapshot、git-refs、process-identity、artifact-sha256 |
| `F13-SERIAL` | 混合 A/B/C 在默认 Feature 并发一和固定 Batch 范围派发 | Core scheduler、SQLite slots/leases、worktrees、混合离线路由 | A/B 串行、C 等待前置；不增加 Task 级并发 | 重复派发/占用槽位/未批准额度不产生额外 Attempt | `test/phase/p09/harness-concurrency-integration.test.ts`；`harness-integration/concurrency-plan.ts`、`p04-9/slot-fixture.ts` | sqlite-snapshot、git-refs、process-identity |
| `F13-OVERLAP` | 显式额度二 + A/B 就绪屏障，真实执行重叠后放行 C | Core scheduler、slots/leases、两 worktree、barrier script、deterministic integration | A/B 实际重叠、独立提交；C baseline 含双方 SHA/文件 | 固定 sleep 冒充或组合验证/祖先证据缺失使 C 不启动 | `test/phase/p09/harness-concurrency-integration.test.ts`；`concurrency-plan.ts`、`p05-7-integration-vertical.ts` | sqlite-snapshot、git-refs、process-identity、notification-delivery |
| `F13-CONTENTION` | 重复唤醒/派发与共享 Git 资源声明，非竞争 Feature 同时可运行 | Core scheduler、dispatch intent/slot、Git 公共锁、worktree resources | 单 owner/Attempt；共享 waiter 排队；非竞争 Feature 不被错误串行化 | 第二 owner、未结算租约或全局串行化失败 | `test/phase/p09/harness-concurrency-integration.test.ts`；`concurrency-plan.ts`、`p04-9/slot-fixture.ts` | sqlite-snapshot、process-identity、git-refs |
| `F13-CONFLICT` | A/B 交付后制造真实 Git 冲突、组合检查失败或输入 SHA 漂移 | deterministic integration worktree、Git operation journal、SQLite verification、Core scheduler | 冲突现场/Git operation 保留，C 不启动，前驱不回退 | 自动选边、强推、未授权修复或伪造组合通过失败；未授权模型启动数为零 | `test/phase/p09/harness-concurrency-integration.test.ts`；`concurrency-plan.ts`、`p05-7-integration-vertical.ts` | sqlite-snapshot、git-refs、process-identity、artifact-sha256 |
| `F14-FAILURE-ROUTING` | 真实 Host/SQLite 项目注入硬限流、可证实短错、认证/配置拒绝与 unknown；规划子组提交畸形/过期/跨项目候选 | Core failure classification、fallback、SQLite Attempt/budget、scripted Runtime、stop evidence | 只选获准备用；旧写入者停止后新 Attempt；预算/历史保留 | unknown/未授权循环、并行 writer、人工阻塞被清除或候选被制造为正式计划均失败 | `test/phase/p09/harness-failure-routing.test.ts`；`failure-plan.ts`、`failure-phase.ts`、`p04-3-failure-routing-integration.test.ts` | sqlite-snapshot、process-identity、artifact-sha256 |
| `F14-VERIFICATION-GATES` | Runtime completed 但真实检查失败/空报告/协议不合约；随后按批准预算修复并重验 | Core Task verification、Node check process、Feature closeout、Feature repair、SQLite verification | 未通过 Task 不 passed；有界修复写代码、停止、重验后交付 | Runtime 文本/退出 0/耗尽预算/缺录制/人工阻塞不得通过；已通过 Task 不重跑 | `test/phase/p09/harness-verification-gates.test.ts`、`harness-git-notification.test.ts`；`failure-plan.ts`、`feature-closeout-default.test.ts`、`p03-7-f005-node-task-verification.test.ts` | sqlite-snapshot、git-refs、artifact-sha256 |
| `F14-GIT-NOTIFICATION` | 真实 commit/bare remote 回执丢失、push 拒绝、exporter/通知渠道故障、outbox 重开 | Core controlled Git、bare remote、Git journal、notification outbox/worker、Artifact/Recorder | 只对账原操作；push 仅重试发布；观测故障不改变业务；逻辑 delivery 去重 | 重复 commit/模型调用、强推、回滚本地成果、正文/秘密泄露或重复投递失败；required Recorder 阻断后继 | `test/phase/p09/harness-git-notification.test.ts`；`failure-plan.ts`、`p03-9/finalization-retry-fixture.ts`、`p07-4/notification-vertical-fixture.ts` | sqlite-snapshot、git-refs、process-identity、artifact-sha256、notification-delivery |
| `F15-CONTROL` | 受监督无模型脚本进程到达 Task/验证屏障后请求 pause/优雅停止 | Host、HostClient、supervised script、SQLite lease/Attempt、Git worktree | 不再认领后继；当前检查/提交收尾；重复命令不新增操作；resume 不重跑 passed Task | pause 后新认领、丢失当前结算、重复停止或重跑失败 | `test/phase/p09/harness-stop-control.test.ts`；`harness-stop/scenarios.ts`、`runtime-recovery/driver.ts`、`p05-10/acceptance-fixture.ts` | process-identity、sqlite-snapshot、git-refs、notification-delivery |
| `F15-CANCEL-CONFIRMED` | 工具子进程活动时取消/超时，观察真实进程身份与确认终止 | supervised process tree、Core stop control、SQLite lease、worktree | 进程组确认停止，结算后释放租约，保留 worktree/停止证明 | 仅父 PID 消失、cancel accepted 或租约过期不算停止 | `test/phase/p09/harness-stop-cancellation.test.ts`；`scenarios.ts`、`runtime-recovery/driver.ts` | process-identity、sqlite-snapshot、artifact-sha256 |
| `F15-CANCEL-UNKNOWN` | 停止探针故意不可用而工具子进程仍活动 | supervised process tree、Core stop control、SQLite quarantine、worktree retention | 写入者/租约隔离，后继阻塞，保留 unknown-stop 证明 | 释放、替代 Attempt 或伪 stopped 失败；清理不能反写业务证明 | `test/phase/p09/harness-stop-cancellation.test.ts`；`scenarios.ts`、`runtime-recovery/driver.ts` | process-identity、sqlite-snapshot、artifact-sha256 |
| `F15-RESTART` | 中断 Host/Runner，保留真实 Git/SQLite/记录后重建 Host，显式 resume | Host rebuild、startup recovery、SQLite、Git worktree、recording/native source | 恢复核验先于派发；新 Attempt；auto/new/required 能力被观察；历史/预算保留 | 恢复前派发、隐式重跑、丢失历史/预算、required 无能力或未知旧 writer 失败 | `test/phase/p09/harness-stop-restart.test.ts`；`scenarios.ts`、`runtime-recovery/driver.ts`、`p05-10/acceptance-fixture.ts` | sqlite-snapshot、git-refs、process-identity、artifact-sha256、notification-delivery |
| `F15-FENCING` | 扣住旧 owner 迟到结果，新代次认领后释放 | Core settlement fence、SQLite Attempt/generation、worktree lease、共享 waiter | 迟到结果只入原诊断；新租约/后继/单次 resume 不变 | 迟到结果推进新 Task、释放新租约、共享 waiter 重叠或第二次执行失败 | `test/phase/p09/harness-stop-fencing.test.ts`；`scenarios.ts`、`runtime-recovery/driver.ts` | sqlite-snapshot、process-identity、git-refs |

### 3.1 可复用证据去重

- 复用身份字段固定为 `sha`、`node`、`adapter`、`inputDigest`、`configDigest`、`scenario`、`runId`。
- 只有同一提交、同一输入/配置摘要、同一场景与 Run 已有 `passed` 证据时才能引用复用；任一字段不匹配必须重新执行，不能复制引用充当通过。
- 每个场景的 `reuse.logical_id` 唯一；当前 `prior_evidence` 均为 `null`。F-012 的 `FREEZE-SESSION-A-TASK-B` 与 P09-11 登记同源，但 P09-11 的证据不是 passed，不能据此复用。

## 4. P09-13 分层验收矩阵

| 维度 | 登记值 | 状态 |
| --- | --- | --- |
| 平台 | macOS 26.6.2，arm64（当前工作区） | 仅本 Task 文档/索引检查，真实进程跨层 not_run |
| Node | 22.19.0、24.14.1、26.7.0（来自 `package.json` engines） | 只有 22.19.0 执行 t016；24/26 未安装/未执行，矩阵 not_run |
| Runtime | Pi（`pi`，Adapter 0.1.0）、Codex（`codex`，Adapter 1.0.0）、Claude（`claude-cli`，Adapter 0.1.0） | 9 个 Node×Runtime 行全部 not_run |
| provider/model | 未获授权配置，row 中保持 null | 不编造供应商/模型 |
| SHA/输入摘要 | 登记基线 `f781f0e...`；`input_digest` 未产生时为 null | 真实 P09-13 运行时冻结 |
| 场景 | `harness-execution-chain` | passed/failed/not_run 逐行记录；当前全部 not_run |

真实 CLI、真实模型和真实飞书只登记待授权范围与预算：

| 项目 | 授权 | 预算 | 状态 |
| --- | --- | --- | --- |
| real-cli | pending | max_runs 3、max_runtime_starts 3（提案） | not_run |
| real-model | pending | max_runs 1、max_runtime_starts 3、max_token_total 100000（提案） | not_run |
| real-feishu | pending | max_deliveries 3（提案） | not_run |

Fake/脚本化结果只证明装配和契约，不计入真实供应商、真实进程停止或 Feishu 投递证据，也不得写成 passed。

## 5. 候选与保留阻塞

本 Task 交付候选清单：

- `docs/engineering/run-flow/harness-runtimes.md`：三 Runtime 执行链路、完成语义和证据边界。
- `docs/engineering/run-flow/README.md`、`lifecycle-checklist.md`：入口导航。
- `docs/acceptance/phase-test-scope.md`：P09-12 分层范围登记。
- `test/helpers/harness-f012-t016/matrix.ts`、`test/modules/p09/f12/t016.test.ts`：局部守护。
- `test/index/phases/P09/features/P09-12/feature.json`、`tasks/F-001.json`～`F-016.json`、`f012`～`f015` Phase 索引、`f016-handoff.json`。
- 本交接文档。

局部核对：`node packages/core/src/adapters/process/scoped-check.ts p09-f12-t016 test/modules/p09/f12/t016.test.ts` exit 0，7 tests passed；索引约定回归 `test/modules/engineering/test-layout.test.ts`、`test/modules/engineering/test-stages.test.ts` 共 17 tests passed。该结果只证明本 Task 的文档/索引一致性，不证明 Feature/Phase。

继续保留的阻塞：

- 缺集成证据：F-012～F-015 的 Phase 真实资源场景全部 not_run。
- 矩阵 not_run：Node 22/24/26 与 P09-13 真实 CLI/模型/飞书均未执行。
- 负责人批准 pending：Task/Feature/Phase 均未签署。
- 既有人工阻塞：项目既有事项不因本文档消失。
- Phase 未签署；未合并 main；未修改生产 SQLite；未修改官方元数据；未为验收重跑全仓。

## 6. 未执行项与边界

- Task 局部仅运行 `node packages/core/src/adapters/process/scoped-check.ts p09-f12-t016 test/modules/p09/f12/t016.test.ts`；不重跑 t001～t015 或历史回归。
- Feature 配置并集、typecheck、check:boundaries、build 未在本 Task 作为门禁执行。
- Phase 真实 Host/SQLite/Git/进程/通知未执行。
- CI 全仓、Node 24/26、真实客户端/模型/飞书、负责人批准均未执行。
- `node scripts/check-run-flow.mjs --check` 的图快照存在既有漂移和未登记拒绝码；本 Task 不通过刷新快照掩盖，已在 `harness-runtimes.md` 说明以源码审阅补足文档。
