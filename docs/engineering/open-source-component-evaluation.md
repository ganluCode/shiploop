# ShipLoop 开源组件替换评估清单

更新时间：2026-11-22

本文记录 ShipLoop 中适合复用成熟开源组件的边界和候选项目。本文只提供评估清单和 PoC 方向，不代表已经决定引入任何依赖。最终选择需要在当前 Node 版本、macOS、本地 SQLite、Git worktree、离线恢复和现有许可证约束下重新核对。

## 1. 评估原则

候选组件按以下顺序评估：

1. 是否解决 ShipLoop 的通用基础设施问题，而不是覆盖 ShipLoop 自己的业务规则。
2. 是否能通过现有 `ports` 接口接入，支持渐进替换和回滚。
3. 开源协议是否适合 ShipLoop 的分发方式，优先 MIT、Apache-2.0、BSD 等宽松协议。
4. GitHub Star、最近提交、Issue 活跃度、维护者响应和依赖健康度。
5. 是否支持 Node 22、24、26，以及 macOS 本地运行。
6. 是否支持当前的 SQLite、Git、进程、CAS、租约、停止确认和审计证据模型。
7. 是否能减少自研代码和故障面，而不是引入另一套需要维护的状态源。

Star 数会随时间变化。正式采用前应重新查看候选项目的仓库页面、许可证、发布版本、Node 支持范围和最近维护记录。

## 2. 当前 ShipLoop 的可替换边界

ShipLoop 已经形成 `application -> ports -> adapters` 的结构。适合替换的是 `adapters` 内的通用实现，`application` 中的业务规则和 `ports` 中的契约应继续由 ShipLoop 管理。

以下规则不能交给基础设施库决定：

- Feature、Task、Run、Attempt、Session 的业务状态。
- DAG 依赖、Task claim、执行槽、预算、CAS 和租约。
- Git 分支起点、集成分支、基线提交、候选提交和自动推送政策。
- 工作区所有权、进程身份、停止确认和不确定状态下的资源保留。
- SQLite 迁移、恢复事实、项目删除顺序和制品引用保护。
- Feature 验收、自动修复、人工审批和飞书通知语义。

## 3. P0 候选

### 3.1 子进程执行

当前自研位置：

- `packages/core/src/adapters/process/command-process.ts`
- `packages/core/src/adapters/process/command-supervisor.ts`
- `packages/core/src/adapters/process/stop-escalation.ts`
- `packages/core/src/adapters/process/probe-process.ts`

候选项目：

- [execa](https://github.com/sindresorhus/execa)，MIT

适合复用的能力：

- Promise 化的 `spawn` / `execFile` 调用。
- 参数和环境变量传递。
- stdout、stderr 和流式输出处理。
- 超时、AbortSignal 和退出错误标准化。

必须继续由 ShipLoop 控制：

- 命令授权、工作目录和环境变量边界。
- 输出脱敏、截断和持久化。
- 子进程树清理、进程身份核对和停止证据。
- Host 恢复时的占用判断。

建议形态：新增 `ExecaCommandAdapter` 实现现有 `CommandProcessPort`，先用于临时测试命令和离线回归，再逐步覆盖生产路径。

评估结果：**高价值，适合局部替换**。

### 3.2 Git 命令适配

当前自研位置：

- `packages/core/src/adapters/fs/git-commit-driver.ts`
- `packages/core/src/adapters/fs/integration-git-workspace.ts`
- `packages/core/src/adapters/fs/recovery-git-reader.ts`
- `packages/core/src/adapters/fs/baseline-repository-guard.ts`
- `packages/core/src/adapters/fs/feature-worktree-preparer.ts`
- `packages/core/src/adapters/fs/feature-worktree-cleaner.ts`

候选项目：

- [simple-git](https://github.com/steveukx/git-js)，MIT

适合复用的能力：

- `status`、`rev-parse`、`branch`、`log`、`diff`、`fetch`、`push`。
- worktree 和远程仓库的基础命令调用。
- Git 命令输出解析和错误标准化。

必须继续由 ShipLoop 控制：

- 分支命名和起点规则。
- 交付基线和集成分支。
- Feature 并发后的确定性合并。
- 提交身份、auto push 授权和远端 SHA 复核。
- worktree 清理、恢复和冲突修复。

建议形态：新增 `SimpleGitAdapter` 实现 Git 读取和基础命令端口。提交、推送和集成仍通过 ShipLoop 的应用服务执行。

评估结果：**高价值，适合局部替换**。

### 3.3 结构化日志

当前自研位置：

- `packages/core/src/adapters/fs/execution-progress.ts`
- `packages/core/src/adapters/fs/execution-debug.ts`
- `packages/core/src/adapters/fs/execution-progress-log.ts`
- `packages/core/src/application/execution-debug.ts`
- `packages/host/src/runtime/host-startup.ts`

候选项目：

- [Pino](https://github.com/pinojs/pino)，MIT

适合复用的能力：

- 结构化 JSON 日志。
- 日志级别、子 logger 和上下文绑定。
- `runId`、`attemptId`、`sessionId`、`featureCode`、`taskCode` 等字段统一输出。
- 标准化错误序列化和日志传输。

必须继续由 ShipLoop 控制：

- 简易进度日志和 debug 日志的生命周期。
- Batch 日志文件布局、游标和轮转策略。
- 业务节点事件和飞书通知语义。
- prompt、模型输出、凭据和代码正文的脱敏策略。

建议形态：Pino 只作为日志写出层，业务事件继续使用独立类型，例如 `RunNodeEvent`、`TaskNodeEvent`、`VerificationNodeEvent`、`GitNodeEvent` 和 `NotificationNodeEvent`。

评估结果：**高价值，风险低**。

## 4. P1 候选

### 4.1 状态机和 Actor 模型

当前自研位置：

- `packages/core/src/application/execution-start.ts`
- `packages/core/src/application/execution-resume.ts`
- `packages/core/src/application/execution-pause.ts`
- `packages/core/src/application/execution-stop.ts`
- `packages/core/src/application/planning-recovery.ts`
- `packages/core/src/application/work-startup-recovery.ts`
- `packages/core/src/ports/execution-*`
- `packages/core/src/ports/work-*`

候选项目：

- [XState](https://github.com/statelyai/xstate)，MIT

适合表达的内容：

- Run、Attempt、Session、Verification、Workspace 的合法状态转换。
- `resume`、`retry-final`、`retry-verification` 和优雅停止路径。
- 状态进入条件、事件和拒绝原因。
- 可视化状态图和模型驱动测试。

不能直接交给 XState：

- SQLite 持久化和 revision/CAS。
- 预算、租约、进程身份和 Git 工作区所有权。
- 真实恢复证据和跨进程重启。

建议形态：XState 只负责状态转换模型，SQLite 继续保存事实，应用服务负责外部条件和事务。先选择 Run 或 Verification 一个子域做 PoC。

评估结果：**结构收益最高，迁移成本中高**。

### 4.2 进程内并发队列

当前自研位置：

- `packages/core/src/application/work-scheduler.ts`
- `packages/core/src/application/integration-plan-scheduler.ts`
- `packages/core/src/adapters/sqlite/execution-slots.ts`
- `packages/core/src/adapters/sqlite/task-claim-store.ts`
- `packages/core/src/application/task-dag.ts`

候选项目：

- [p-queue](https://github.com/sindresorhus/p-queue)，MIT

适合复用的能力：

- 进程内并发度限制。
- 暂停和恢复队列。
- Promise 任务的排队和完成通知。

不能替代：

- SQLite claim、租约和 CAS。
- Host 重启恢复。
- DAG 依赖和 Batch 预算。
- Git 集成锁和 Workspace 所有权。

建议形态：让 SQLite/DAG/租约决定任务是否可运行，再让 `p-queue` 负责当前 Host 内的执行排队。

评估结果：**适合局部替换，不适合作为持久化调度器**。

### 4.3 SQL 查询构建

当前自研位置：

- `packages/core/src/adapters/sqlite`
- `packages/core/src/adapters/sqlite/migrations.ts`
- `packages/core/src/adapters/sqlite/session.ts`
- `packages/core/src/adapters/sqlite/state-store.ts`

候选项目：

- [Kysely](https://github.com/kysely-org/kysely)，MIT
- [Drizzle ORM](https://github.com/drizzle-team/drizzle-orm)，MIT

Kysely 更适合：

- 类型安全的复杂查询。
- 统计查询和只读 Projection。
- retention evaluation、delivery query、execution control query 等新查询模块。

Drizzle 更适合：

- 普通新表。
- 新增的 CRUD 模块。
- 不涉及复杂 CAS、恢复和迁移兼容的业务数据。

当前不建议迁移：

- 全部 SQLite migration。
- 核心 CAS 写入。
- 维护租约和项目删除。
- 启动恢复、制品引用分析和大批量清理。

评估结果：**Kysely 适合先做查询层 PoC，Drizzle 适合新模块评估，均不建议全量替换**。

## 5. P2 候选

### 5.1 文件监听

候选项目：

- [chokidar](https://github.com/paulmillr/chokidar)，MIT

适合 `shiploop.yaml`、Skills、项目文档索引和配置变更监听。配置解析、字段校验、模型切换边界和审计记录仍由 ShipLoop 管理。

评估结果：**可以替换，但当前优先级低**。

### 5.2 OpenTelemetry

候选项目：

- [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js)，Apache-2.0

适合把一条执行链串成 Trace：

```text
feature.run
  ├─ execution.preflight
  ├─ task.claim
  ├─ runtime.session
  ├─ model.request
  ├─ verification.run
  ├─ git.commit
  ├─ git.push
  ├─ feature.closeout
  └─ notification.deliver
```

建议记录：

- `projectId`、`phaseId`、`featureId`、`taskId`。
- `runId`、`attemptId`、`sessionId`。
- provider、model、status、errorCode、durationMs。
- input、output、cache token 的汇总值。

不要记录：

- 完整 prompt。
- 完整模型输出。
- 凭据。
- 代码正文。

评估结果：**观测收益高，适合在 Pino 结构化日志之后接入**。

## 6. 暂不建议引入

### 6.1 Temporal

- [Temporal TypeScript SDK](https://github.com/temporalio/sdk-typescript)，MIT

Temporal 能处理持久化 Workflow、Activity、长任务和恢复，但会引入服务端或 Cloud 依赖。它还会改变 SQLite 和 Workflow History 的事实边界，并增加本地桌面部署、离线运行、Git worktree 所有权和双写一致性问题。

当前建议：保留 ShipLoop 的本地执行模型。未来需要跨机器 Worker、远程项目和服务端调度时再专项评估。

### 6.2 BullMQ

- [BullMQ](https://github.com/taskforcesh/bullmq)，MIT

BullMQ 需要 Redis 等外部队列基础设施，与当前本地 Host、SQLite、本地 Git 和桌面部署模型不一致。引入后需要额外维护 Redis 生命周期、队列事实、SQLite 事实和恢复策略。

当前建议：不引入。只有在 ShipLoop 变成多 Host、多机器、远程 Worker 平台后再评估。

### 6.3 全量 ORM 重写

不建议用 Prisma、Drizzle 或其他 ORM 全量替换现有 SQLite 层。当前核心数据库代码依赖自定义 migration、CAS、事务、维护租约、项目删除顺序、启动恢复和证据清理。全量迁移会扩大回归面，并不会自动解决这些业务一致性问题。

## 7. 建议实施顺序

### 第一批

1. Pino 统一结构化日志。
2. OpenTelemetry 建立 Run/Attempt/Session 链路。
3. Execa 做 `CommandProcessPort` 的底层适配器。
4. simple-git 做 Git 读取和基础命令适配器。

这批主要解决日志难查、执行位置不清楚、Git 结果不透明和命令失败难定位的问题。

### 第二批

1. XState 对 Run 或 Verification 做状态机 PoC。
2. p-queue 替换单 Host 内的进程级并发排队。
3. Kysely 在一个只读查询模块中试点。

这批主要解决状态门禁分散、进程内调度重复和复杂 SQL 可读性问题。

### 第三批

1. Chokidar 替换配置监听。
2. Kysely 扩展到更多只读 Projection。
3. OpenTelemetry 增加指标和错误聚合。

## 8. 每个候选必须完成的 PoC

任何候选项目进入生产代码前，至少完成以下验证：

- Node 22、24、26 各运行一次专项测试。
- macOS 下的正常路径和异常路径。
- 超时、取消、进程退出、Host 重启和重复命令。
- SQLite 事务、CAS、租约和数据恢复不受影响。
- Git worktree、分支起点、提交、push 和远端 SHA 校验不受影响。
- 许可证、依赖树和构建产物检查。
- 失败时可以保留现有实现并回滚适配器。
- 不增加第二套业务事实源。

## 9. 初步推荐组合

### 组合 A：可靠执行基础设施

- execa
- simple-git
- Pino

适合优先降低命令、Git 和日志基础设施的自研维护量。

### 组合 B：状态和诊断治理

- XState
- Pino
- OpenTelemetry JS

适合优先解决 Run 主链路复杂、恢复门禁分散和故障定位慢的问题。

### 组合 C：渐进式数据库治理

- Kysely
- Pino
- OpenTelemetry JS

适合改善新查询和诊断，同时继续保留 better-sqlite3、现有 migration、CAS 和租约。

当前建议优先评估 **组合 B**，随后评估组合 A。组合 B 更直接对应 ShipLoop 近期反复出现的状态恢复、通知、日志和接线问题。

## 10. 决策记录模板

每个组件最终采用前补充以下信息：

```text
组件：
候选仓库：
用途：
替换的现有适配器：
保留的 ShipLoop 业务规则：
许可证：
决策时 Star 数：
最近发布版本：
Node 22/24/26 验证：
macOS 验证：
专项测试：
回滚方式：
结论：采用 / 保留现有实现 / 暂缓
```
