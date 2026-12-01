# 三 Runtime 执行链路与完成语义

状态：按当前工作区源码审阅的行为说明，不是实时状态页、不是 Phase 验收报告。三种 Runtime 指 Pi、Codex、Claude；它们共用 Core 的 Run/Attempt/Session、预算、租约、DAG、验证、Git 和恢复事实，差异只在可信 Host 装配与原生 Adapter。

本页补足 `flow-data.js` 当前图尚未展开的 Harness 部分。图仍以 Pi 为主，源码漂移结论以 `node scripts/check-run-flow.mjs --check` 的实际输出为准；本页不修改图快照，也不把文档检查当作业务通过。

## 1. 标识、Adapter 与所有权

| Runtime | 配置/用户输入 | 受信注册 ID | Adapter/入口 | 所有权 |
| --- | --- | --- | --- | --- |
| Pi | `pi`，兼容别名 `pi_agent`（`createStaticRuntimeRegistry` 对 `runtimeId=pi` 内置） | `pi` | `productionPiOptions`、`createPiWorkRuntimeFactory`、`createPiHarnessBridge` | Host 保留历史默认装配；Core 仍拥有执行身份、预算、租约、验证和提交 |
| Codex | `codex_cli`；只有可信安装描述符显式提供 `inputAliases` 时才解析到注册 ID，缺省不按厂商名猜测 | `codex` | `createCodexWorkRuntimeFactory`、`createCodexAdapter`、`createCodexPreparation` | Host 负责原生认证/探测/进程；Core 负责单次执行、结果/停止证据、失败路由和业务状态 |
| Claude | `claude_code`；只有可信安装描述符显式提供 `inputAliases` 时才解析到注册 ID，缺省不按厂商名猜测 | `claude-cli` | `createClaudeHarnessWorkRuntimeFactory`、`createClaudeHarnessConnection`、`negotiateClaudeCli` | 同 Codex；前置协议/版本/PreToolUse 能力缺口必须明确拒绝，不静默降级 |

装配入口：`start-entry.ts` 的 `runHostStartEntry` → `productionHarnessOptions(dataRoot, installation?, commandProcessBackend?)` → `createProductionHarnessFactory`。无 `installation` 时保留旧 Pi 装配；空数据根不会 advertise Codex/Claude，非 Pi 策略的 readiness 返回稳定 `production_harness_runtime_uninstalled`。需要 Host 的运行必须使用临时 `dataRoot`，不连接正式数据根。

`createStaticRuntimeRegistry` 是唯一内存注册入口：重复/未知 runtimeId、provider/model 与能力目录不一致、v1 缺显式 bridge、未知契约版本均在 Adapter 调用前拒绝，不回退 Pi。三种 Runtime 进入同一 v2 `prepare → start → first send → result/usage/events/stopped` 执行面。

## 2. 各阶段实际入口

| 阶段 | 实际入口 | 行为与边界 |
| --- | --- | --- |
| Planner | `createPlanningDispatchPrepareService`（`packages/core/src/application/planning-dispatch.ts`）；`startProductionPlanningBridge`（`packages/host/src/runtime/production-planning-bridge.ts`）；`createRuntimeExecutionService`（Core） | 规划 Run 使用 planning 专用工作区、输入、预算和认领身份；工具桥只暴露受信 planning-only 通道。Runtime completed 只进入候选/结算流程，候选批准仍由 `submitPlanningCandidateDecision` 单独执行，编码不会在批准前开始。 |
| Task | `createExecutionService`（`execution-service.ts`）→ `createRuntimeExecutionService` → `createRuntimeSettlementService`；`assembleWorkTaskVerification` 与 `selectFrozenTaskChecks`（`work-task-verification.ts`） | Task 只在既有 DAG、审批、输入摘要、CAS、租约与预算准入后启动。Runtime 结果、事件水位、录制和独立停止证据分别观察；只有 `terminal=completed`、停止确认、录制完整和冻结局部检查真实通过才可交给 Task 结算。 |
| Feature 修复 | `resolveFeatureAutoFixPolicy`（`feature-auto-fix-policy.ts`）；`createFeatureCloseoutCoordinator`（`feature-closeout.ts`）；`executeFeatureRepair`（`adapters/sqlite/feature-repair.ts`）；`createFinalizationExecutionService` | 只有 Feature 检查失败且已批准 `featureAutoFix` 策略、剩余次数和父预算允许时才进入修复。修复 Runtime 完成后必须先确认停止，再针对新代码重新执行 Feature 检查；次数耗尽、停止未知、人工阻塞或预算不足都阻止交付。 |
| 并发集成 | `createWorkScheduler`、`createBatchFinalizationRuntime`、`createDeterministicIntegrationService`（`deterministic-integration.ts`）、`createIntegrationExecutionPlan`（`ports/integration-execution-plan.ts`） | Feature 并发额度、固定 Batch 范围、DAG、worktree 和共享资源仍由既有 Controller/资源模型判定，默认并发一。Runtime 类型不改变确定性 mergeOrder、前驱 SHA 绑定或组合验证；业务 Task 已通过不等于代码集成成功。 |
| 停止/恢复 | `createExecutionStopControl`、`createHostStopController`、`createWorkStartupRecovery`、`createExecutionResumeService`、`createWorkRecoveryContinuationService` | pause/cancel/timeout/Host quiesce 走同一控制面。cancel accepted、结果终态和 stopped confirmed 分开；进程退出、租约过期、日志结束或 Runtime completed 都不能单独证明无写入者。恢复先完成启动核验，显式 resume 才创建新 Attempt，旧 Run/Attempt/失败和累计预算保留。 |
| 通知 | `deriveSessionStartNotification`（SQLite 投影）、`createNotificationProjectionService`、`createNotificationDeliveryService`、`createNotificationRuntime`；Host 侧 `production-feishu.ts` | 启动通知只来自已提交的真实 Session started 事实，同一 Session 重放/重试不新增；完成、失败、暂停、恢复和人工事项通知沿用持久 outbox/worker。Runtime completed 不得渲染为 Task 或 Feature 成功；通知失败不回滚业务。 |

## 3. 四种“成功”不是同一个事实

| 状态 | 产生位置 | 能证明什么 | 不能证明什么 |
| --- | --- | --- | --- |
| Runtime completed | Adapter 返回并通过 `validateRuntimeExecutionResult`；`createRuntimeSettlementService` 写入 runtime-settlement | 本次原生执行报告正常完成、退出码符合结果，并保留结果/用量/录制引用 | 不证明局部检查通过、不证明 Task passed、不证明 Git 提交或 Feature delivery、更不证明人工批准 |
| Task passed | `assembleWorkTaskVerification` 执行冻结局部检查并通过，Task DAG 结算 `passed` | 本 Attempt 的代码、检查和停止证据满足该 Task 的确认策略 | 不证明整个 Feature 通过，也不自动授权推送/合并 |
| Feature delivery | `createFeatureCloseoutCoordinator` / `createFeatureCloseoutDelivery` / `createFinalizationGitDelivery` 完成验收、提交/可选推送和交付记录 | 当前 Feature 的检查、交付政策和 Git 操作已有持久回执 | 不证明 Phase 全部覆盖，不证明负责人批准，不等于合并 main |
| 人工批准 | `submitPlanningCandidateDecision`、`evaluateFeatureFinalApproval`、Phase 交付审批入口的显式决定 | 授权主体对当前摘要的计划/验收/阶段候选作出决定 | 不能由模型文本、Runtime completed、提交成功或 CI 绿灯自动代签 |

## 4. 命令与证据边界

现有命令只用于局部/索引检查，例如：

```bash
node packages/core/src/adapters/process/scoped-check.ts p09-f12-t016 test/modules/p09/f12/t016.test.ts
node scripts/check-run-flow.mjs --check
node scripts/run-tests.ts test/modules/runtime/task-model-hot-update.test.ts
```

真实 CLI、真实模型和真实飞书不在本页执行；F-016 也不执行。需要真实资源时必须使用 temporary dataRoot、隔离 SQLite/Git、loopback HostClient、受控无模型脚本或明确授权的真实调用。**no real model**、**no real Feishu**：当前没有在线模型或飞书投递证据。Fake/脚本化 Harness 结果只能证明装配和契约，不得记为真实供应商、真实进程停止或 Phase 通过。
