# Feature 启动条件与阻塞审计

日期：2026-11-11，时区 Asia/Shanghai。

更新：审计后的五项问题已进入修复与验收，详见
`docs/superpowers/plans/2026-11-11-feature-start-repair.md`。下文保留发现时的原始证据，
其中“尚未修复/可能阻塞”描述审计时状态，不代表修复后状态。

范围：当前 dirty worktree 的实际源码；desktop-platform P01-F02 的正式 HostClient 只读查询；从 CLI/Host 到首次模型调用，以及开始前可以预知的验收/交付条件。未启动模型、未执行 resume、未改生产状态、未运行测试或重新构建。本次仅新增本文。

这是当前行为的清单，不是新增门禁的建议。下列每组列出参与业务判断的字段和派生身份；通用 JSON 类型、字符串长度、未知字段、协议大小限制不逐项展开成独立业务门禁。文件名中的 Phase 编号是源码历史，不表示当前正在重新验收旧 Phase。

## 1. 结论

连续阻塞不能简单归因于“安全检查太多”。当前同时存在：

1. 必须保留的归属、授权、并发防重和进程停止检查。
2. 可以在执行前汇总、却推迟到认领甚至模型启动阶段才发现的配置缺口。
3. 新旧契约不一致和旧单 Feature 假设残留，导致合法状态被误拒绝。
4. 诊断只展示当前层/当前首个问题，造成修一个再冒一个。

**本次发现 F02 恢复仍有实际代码错误：恢复服务和现场读取器使用 Batch 的锚点 Feature F01，而不是待恢复 Run 所属的 F02。不能据前一轮两个 Bug 已修就断言整条 resume 链已经打通。**

## 2. 实际执行链

```mermaid
flowchart TD
  A[CLI 参数与项目配置] --> B[Host 发现、认证、就绪]
  B --> C{新执行还是恢复}
  C -->|新执行| D[preview 范围、审批、依赖、基线、预算提案]
  D --> E[start 事务重核并创建 Batch / Run]
  C -->|恢复| F[resume 状态、停止证据、原预算、审批、工作区复核]
  F --> G[恢复原 Run 并登记派发意图]
  E --> H[持久调度与并发槽位]
  G --> H
  H --> I[前置 Feature 交付与依赖集成]
  I --> J[Task DAG 与有效 passed 证据]
  J --> K[Task 检查、Runtime、Profile、输入准备]
  K --> L[Task 原子认领、Attempt 额度、租约]
  L --> M[创建或复用 worktree，接收依赖基线]
  M --> N[Session / invocation、Runtime 额度、凭据与工具准备]
  N --> O[模型实际调用]
  O --> P[停止与证据落盘、Task 局部检查、commit / push]
  P --> J
  J -->|编码 Task 全部有效通过| Q[Feature 局部验收与最多配置次数的自动修复]
  Q --> R[交付提交、push、集成与后继调度]
```

注意：`preview ready` 目前只表示执行授权预览就绪；`start accepted` 表示意图已接受；`Run queued` 表示尚待调度。三者都不能证明模型已启动。

## 3. 全部业务检查变量清单

### G01. CLI、传输与命令幂等

- `operation`、命令参数结构、`schemaVersion`、`protocolVersion` 必须受支持。
- `projectId`、`featureIds` / `phaseId`、`runId` / `batchId` 必须匹配命令形态。
- `dataRoot` 必须能规范化，不能连到另一套数据根。
- `commandId`、`requestDigest`、已有 receipt 状态必须一致；同 ID 同请求重放，异请求拒绝。
- `expectedRevision` 必须命中被修改目标当前 revision。
- 响应 operation、scope、结果结构与客户端校验契约必须一致。
- 读请求也可能因响应格式校验失败而在进入执行命令之前停止；本轮之前的 `approval_decisions_invalid` 属于这一类。

### G02. Host 与操作系统访问

- discovery 中的 Host 实例、PID、监听地址、数据根身份与握手一致。
- 本机认证 token、文件所有者/权限、发现文件形态合法。
- Host 为 `ready`，没有进入 quiesce/stop。
- startup recovery 已完成，未知进程或隔离资源不能绕过。
- 单写入者锁真实有效；`writer.lock` 访问失败与锁被占用、Host 已停止是不同事实。
- 当前调用进程必须有数据根、仓库、worktree 所需的 OS/沙箱访问权。
- Host 未运行时，CLI 的受控启动可启动 Host；这不代表获准启动任何模型。

### G03. 项目、Phase、Feature 归属与生命周期

- principal 能力和项目可见范围允许该操作。
- 项目存在且 `project.status === active`。
- Phase 属于项目，且执行时 `phase.status === open`。
- Feature 属于对应项目和 Phase，目标不是错误归属的 UUID。
- Feature 有 coding Task；Task 的 `projectId`、`featureId` 与计划一致。
- 待执行集合通常来自 `pending` / 获准返工的 `failed`，不是按所有历史 Task 行计数。
- 已完成交付的前置成员可进入依赖范围，但不应因此再次执行。
- `batch.featureId` 是历史锚点，**不能替代任意成员 Run 的 `run.featureId`**。

### G04. 计划与审批身份

- `feature.planDigest` 非空，且能从实际任务/验收/需求引用/依赖重算一致。
- `feature.planStatus` 为 approved，当前完整身份有有效 approved 决定。
- 审批记录的 `subjectDigest`、`checkPolicyDigest`、`decisionId` 与核验一致。
- 没有当前拒绝、计划改变、检查政策改变或状态不一致。
- Batch 冻结的 member approval 与目标 Feature 当前有效批准相符。
- 审批历史可以保留同计划不同检查政策的记录；它们不是重复批准错误。
- `decisions[].current` 当前按 planDigest 绑定；`currentDecision` 优先选择 validity 指向的同计划决定。

### G05. 新执行的 preview 与 start 复核

- 范围非空且属于同一 Phase；选择的依赖闭包及实际执行成员要区分。
- 无冲突的活动 Run、同 Phase 活动 Batch、baseline operation 占用。
- `previewDigest` 与当前计划、代码、策略、权限、输入、预算、依赖状态相符。
- 项目/Phase/Feature revision、Task 策略摘要、权限摘要在准备与提交之间未漂移。
- `retryBatchId` 如提供，必须属于原获准范围和允许的重试情形。
- 新建 Run 数不超过剩余 `maxRuns`；首次创建与恢复原 Run 必须使用不同语义。
- 仓库绑定、预览代码基线及获准预算在事务提交前再次重核。
- 可授权但依赖代码待集成的成员使用 `authorization_ready`，不得冒称编码就绪。

### G06. 恢复原 Run 的额外检查

- 原 Run 必须是可恢复的 paused，终态不能被 resume 重开。
- 父 Batch 不得终态、取消中、停止不确定；允许的 queued/running/paused 分支不同。
- `pauseRequestedAt` 与状态要在正式恢复事务中一致解除。
- 没有活动 Attempt、未结算 held/quarantined lease、dispatch claim/slot 占用。
- 停止证据必须可信；`startedAt=null` 单独不足以证明进程从未启动。
- 既有工作区为 ready/retained，仓库、路径、分支及观察摘要可信。
- 有执行历史但现场工作区丢失时拒绝用新 Session 绕过。
- 计划批准、策略、权限、输入、工作区 revision、`resumeDigest` 在事务内再次相符。
- 沿用原 Batch/Run 累计预算与 deadline，不重置计数。
- 原 Run 的 resume 不再要求新的 `maxRuns` 名额；本项上一轮已修。
- planning / finalization-only / coding 有独立分支，不能互换执行目的。
- Batch 级恢复的 application 当前只接受恰好一个非终态且 paused 的 Run；多个并发暂停 Run 尚不能按这个入口一次性恢复。

### G07. Feature DAG 与依赖交付

- Feature 节点、边属于同项目同 Phase，节点存在、边不重复、无自依赖、无环。
- 直接前置 Feature `status === completed`；失败、取消、跳过不能当作完成依赖。
- 前置交付及边级 integration evidence 存在且 passed。
- 集成证据不能为 stale/drift/blocked；交付 SHA、tree、输入摘要与计划版本相符。
- 单前置使用该前置实际交付；多前置使用受控集成结果，不能按“上一次执行”推断。
- `run_execution_baselines` / 集成授权固定目标 SHA，不用可变 main HEAD 代替。
- 依赖未完成正常排队；自动准备集成应由 Core 驱动，不能要求用户手改通过标记。

### G08. 调度器、并发与资源

- 持久派发意图存在，项目/Batch/Feature/Run/purpose/scope/workKey/dispatchOrdinal 身份相符。
- 调度器和 claim consumer、输入准备、Feature 收尾 consumer 已装配。
- Batch 获准并发快照有效；`maxConcurrentWorks` 缺省 1，合法范围 1..16。
- 全局/项目并发约束、持久槽位和资源组允许本次执行。
- dispatch claimVersion、slotId、ownerId、hostInstanceId 与当前执行围栏相符。
- workspace writer、repo/Git 操作等共享资源没有不兼容占用。
- 租约可续且未被隔离；租约到期不等于进程停止，不能直接抢占。
- 调度器被唤醒或周期补扫；终态/暂停与槽位结算不能只靠内存信号。

### G09. Task DAG 与通过证据

- Batch scope/config 和 Run input snapshot 的 schema、成员、purpose、scopeDigest 一致。
- `pendingTaskIds`、实际 coding Task 集合、config.tasks、permissions 集合一致。
- Task 依赖无缺失、跨 Feature、重复边、自依赖和环。
- `workKey`、planDigest、策略副本摘要、权限摘要、输入快照可重算一致。
- Run/Batch 未请求暂停或取消，处于允许调度的状态。
- 当前 Task 没有 `manualBlock`，上游没有未决阻塞。
- 所有前置 Task 必须有有效 passed 证据，不能只相信 Task.status。
- 有效证据绑定 succeeded Attempt、exitCode=0、终止时间、codeRef、executionVersion。
- 证据中的审批、检查政策、策略、权限、必需输入 version/hash 与当前冻结身份一致。
- 活动 Task、未释放资源不能被重复认领。

### G10. 所有预算及时间变量

| 层 | 限额 | 对照的实际值/时钟 |
| --- | --- | --- |
| Batch 新 Run | maxRuns | runsCreated；仅新建时消费 |
| Batch Attempt | maxTotalAttempts | attemptsCreated |
| Batch Runtime | maxRuntimeStarts | runtimeStarts |
| Batch 无进展 | maxNoProgressRuns | noProgressRuns |
| Batch 截止 | deadlineUtcMs / deadlineAtUtcMs | nowUtcMs |
| Batch 可选资源 | maxTokenTotal / maxCostTotal | tokenUsed / costUsed；当前链路未完整统一 |
| Run Attempt | maxAttemptsPerRun | run.attemptsCreated |
| Run 时间 | runTimeLimitMs | startedAtUtcMs 与当前时间；具体阶段另有 createdAt 回退 |
| Task 总尝试 | maxAttemptsPerTask（若配置） | Task attemptCounter |
| Task 代码尝试 | maxCodeAttempts，缺省 3 | codeAttemptsUsed；基础设施失败有独立结算 |
| Session | workTimeoutMs | 与父 Run/Batch 剩余时间取小值 |
| Tool | toolTimeoutMs / commandTimeoutMs | 还受 Session/父层剩余时间约束 |
| Pi 请求 | maxRequests，普通任务缺省 256 | 本 Session 请求次数 |
| Pi 输入 | 2026-11-12 已移除 ShipLoop 额外限制 | 沿用 Pi Provider/Model 上下文配置；旧 maxInputBytes 只兼容读取 |
| Pi 单次输出 | 2026-11-12 已移除 ShipLoop 额外限制 | 沿用 Pi Model maxTokens；旧 maxOutputTokens 只兼容读取 |
| Runtime 记录 | maxEvents=10000、maxOutputBytes=8000000 | 本次公开事件数、输出字节 |

Core 通用 Session/Tool 缺省分别是 60 秒/30 秒；F02 的已冻结策略显式为 2 小时/10 分钟，因此本项目不使用这两个短缺省。

### G11. Profile、测试政策与执行输入

- 生产装配存在 ProfileStore 时必须有已确认 Profile；所引用 module/version/依赖选择合法。
- 编码输入当前捕获已确认 Profile 的模块快照；不能把独立的 `matchTaskModules` 查询所有条件都误称为每次 coding 的必经门禁。
- 每个 Task 可选择到局部检查，且至少一项 required；Feature 有自己的明确检查范围。
- 检查定义合法：checkKey、scope、argv、cwdRef、environmentRef、timeout、requirementRefs。
- Feature.sourceRefs 与 Task.requirementsRefs 对应制品存在、归属正确、ready、version/hash/size 相符。
- 输入正文经受控读取器捕获，固定为 snapshot/manifest/prompt 制品，发布完成且摘要一致。
- 必需输入请求缺省最多 16 项；上下文缺省 prompt 400000 字节、required snapshot 300000 字节、引用 64 项。
- checkPolicy copy 与 executionConfig 各有 16384 字节上限；Task 输入应只注入自己的检查副本，完整政策摘要仍保留。
- 如选择 knowledge：知识读取端口、来源可用性、范围与读取预算通过；未选择不应强制检索。
- 有代码失败历史时，rework 需直接上一终态 Attempt、原现场与 ready 的失败证据；最多 16 个失败证据引用。
- 基础设施失败不得冒充代码失败，不能因此要求模型“修代码”或错误扣代码返工额度。
- 输入准备后、认领和启动前重核 snapshot/manifest/prompt hash、taskRevision、strategyCopyDigest、permissionsDigest。

### G12. 仓库、分支、worktree 与进程

- repositoryBindingId/revision、repoIdentity、canonicalPath、gitCommonDir 可验证。
- Feature 固定 branchName、worktree 路径、原创建 baseCommit 与目标 execution baseline 分开保存。
- 新 worktree：路径/分支未被他人占用，父路径无不允许的符号链接或身份变化。
- 既有 worktree：directoryIdentity、登记分支、预期 HEAD 与 journal 相符。
- 接收前置代码：未包含目标时需干净且可快进；分叉、未知 HEAD、未跟踪/忽略内容冲突拒绝。
- integration intent 与完成 HEAD checkpoint 可恢复，不因 Git 已执行、回执未落库而重复操作。
- 旧 Git 进程停止已确认；未知进程不能绕过。
- Git 操作由受监督进程执行，有命令结果、输出边界、停止证据。
- 源工作区、分支引用、index 等保护检查不能被操作意外改写。
- claim 的 workspace token、资源占用、Attempt/owner/host/executionVersion 围栏必须保持一致。

### G13. Runtime、provider、认证、工具和资源

- Runtime adapter 已注册；生产未配置私有 pi/runtime.json 时能力目录为空。
- Task 冻结 runtime/provider/model 与能力目录、生产 provider/model 白名单兼容。
- credentialRef 为对应 provider 的受信引用，私有认证可解析；注册模型不等于真实认证有效。
- 主模型及 fallback 是已冻结的路由，备用模型同样要满足认证、能力、授权、预算。
- Runtime descriptor 支持相应 permission grants 与 trusted_project isolation。
- prompt/inputManifest 必须来自当前调用已绑定的受信输入读取器，不能跨调用或跨项目。
- 项目文档快照唯一、内容可读、摘要正确；必要时发布受信 project-documents 输入。
- 选定 Skills 与项目上下文可解析；不能默认加载用户全部全局资源。
- Node/Pi runner 可启动，rg 可解析，Bootstrap 私有文件及目录可写。
- SessionId/invocationId/parentSessionId、Attempt claim、Runtime 启动预占一致；相同回执重放不能重复启动。
- stop/cancel 与启动竞争期间再次检查围栏和父 deadline。
- 可选 inference preflight 默认关闭；如启用，需要隔离探测、当前授权及探测预算；本审计没有启用或执行。
- thinkingLevel/codemode 影响运行行为，合法性需要检查；不是额外人工审批。
- 网络、服务端、配额及认证状态只有真实调用才能最终证明；本次未验证。

### G14. 虽在写代码后触发、但应在启动前提示的收尾条件

- Task Verifier 与 Feature closeout consumer 已真实装配，不只是接口存在。
- Task 只跑该 Task 检查，Feature 跑该 Feature 检查；不能静默退回项目全量测试。
- Runtime complete、进程已停、记录完整、证据制品可读；代码/执行/检查身份未漂移。
- Task 验收通过后需要本地 commit：完整 deliveryPolicy、commitMode、已确认 gitIdentity。
- commit 的路径范围、expected HEAD、验证后的 codeDigest 与 Git 操作结果相符。
- auto_push 开启时，还需 remote、目标分支、认证与推送结果；不能把推送失败当成已 push。
- Feature 自动修复需要 enabled、maxRepairs、有效修复策略（缺省 high）及可用父执行授权；最多修复次数不等于无限尝试。
- 没有显式人工事项时不应每个 Feature 都额外要求人工放行；Phase 负责人验收是独立流程。
- 飞书通知属于结果旁路；通知失败不应伪造执行成功，也不应充当编码启动门禁。

## 4. 本次新发现的问题

### P1：Run 恢复错用 Batch 锚点 Feature，F02 会复核到 F01

证据链：

1. 现场 Batch.featureId=F01，成员包括 F01/F02；目标 Run.featureId=F02。
2. `application/execution-resume.ts:470` 将 prepared.featureId 设为 batch.featureId。
3. 同文件 `:659` 用 prepared.featureId 读取计划/审批，`:675` 可返回 authorization_invalid。
4. 现场 F02 的批准 valid=true，F01 对当前政策的查询为 check_policy_changed。
5. 因而恢复 F02 的提交阶段可能因 F01 的批准被拒绝；即使 F01 重新批准，也会有 F01/F02 resumeDigest 不一致风险。

同类错误：`adapters/sqlite/execution-resume.ts:108` 在 Run 级恢复时也按 batch.featureId 选择 managed workspace。随后 `execution-store.ts` Run 恢复又按 run.featureId 检查工作区，准备与提交两端身份不同，可再次报 workspace_invalid。

建议：统一以已解析目标 Run 的 Feature 身份为准；Batch 级恢复按实际成员逐个处理。必须同时修 application、facts reader、批恢复存储假设并添加“Batch 锚点 != Run Feature”的无 LLM 回归。不要通过重新批准 F01 或改 Batch 锚点规避。

本次结论为源码与现场身份交叉核对；未提交生产 resume 来触发新失败回执。

### P1：preview 未提供完整的生产离线启动检查

`application/execution-preview.ts:452` 仅在 featureChecksByFeature 存在时检查 Task/Feature 测试配置。没有映射的旧配置可能预览通过，之后在 `work-execution.ts:909` 被 selectFrozenTaskChecks 拒绝。

Profile 的确认门禁位于 `execution-input-prepare.ts:453`；Runtime registry、工具解析、凭据引用与交付身份也散在后续阶段。preview 明确不承诺 Runtime 能力，因此不是违反现有注释，但不能满足“一次发现启动前问题”的生产体验。

建议：保留授权 preview 的概念，增加或扩展统一的无 LLM preflight 报告，一次列出 Profile、策略、全部主备模型注册、认证存在性、工具、文档、检查、Git 身份、工作区和可准备基线。认证/网络只区分“静态就绪”与“真实未验证”，不自动发探测请求。

### P2：整个项目 verification 摘要使不相关 Feature 相互影响

`application/plan-approval-verification.ts:64` 将整个有效 verification 段传入 computeFeatureCheckPolicyDigest，并没有按目标 Feature/Task 裁剪。

因此改 F03 的检查映射，即使 F02 的检查未变，也可能使 F02 的批准、Batch 冻结身份、已通过 Task 证据失效。这是当前合同的真实行为，不是用户乱改数据。只缩小注入 prompt 的副本不能解决，因为摘要仍是整个政策。

建议：按 Feature 的实际适用检查定义和共享规则计算身份；保留影响所有成员的公共规则。涉及历史批准和已冻结 Batch，需要兼容策略，不能直接全库重算摘要。

### P2：Token/费用上限存在即被 Task DAG 视为耗尽

`application/task-dag.ts:168` 使用 `limits.maxCostTotal !== undefined || limits.maxTokenTotal !== undefined` 参与 exhausted；未比较实际使用量和上限。

同时通用预算评估器允许把未知 usage 表达为 unconfirmedDimensions，resume 的调用又没有提供 tokenUsed/costUsed。不同层没有一致语义。

建议：暂不支持时明确报告 resource_budget_unsupported / usage_unconfirmed；已支持时用真实持久累计量检查。不能将“设置了上限”报告为真实预算耗尽。F02 当前未设置这两项，所以不是现场阻塞原因。

### P2：恢复诊断把历史 planning Task 混入 coding 交付统计

F02 `getFeature` / schedule 是 7 个 coding Task；getRunRecovery 的 finalization.axes.tasks 是 9 个，包含 2 个历史规划 Task，其中 1 个 failed。

`adapters/sqlite/feature-delivery-query-store.ts:287` 没有 kind='coding' 过滤。业务计划读取和实际 closeout 使用的 getFeaturePlan 已过滤 coding，不能据此认定实际验收必然失败；**已确认的是报告误导**，会让操作者误判还有历史任务需要执行/验收。

建议：业务交付统计排除 planning，规划历史单列，保留历史证据。

### P2：部分失败仍只显示本层原因，缺少完整阻塞链

WorkScheduler 逐层提前返回；featureAdmission catch 可变成 scheduler_capability_missing；prepareClaim 异常的内存调度结果为 claim_rejected，虽然持久 Run.reason 可保留具体 reason。恢复 nextSteps 的 executable 也不代表后续所有配置和事务重核已通过。

建议：独立离线诊断返回 stage、targetFeatureId、字段、实际值/期望值、依赖项、是否可自动准备、正式修复入口；保存有限 cause chain。不要为了汇总错误而在未授权时执行 Git 或模型。

### 需定案：不同动作仍共用过多预算门槛

coding / planning / finalization-only 的恢复检查分支不同；零模型收尾仍可能被 Attempt/Runtime 启动额度挡住。上一轮 maxRuns Bug 是这一类问题的已确认实例。

建议按动作的资源增量判断：新 Run 扣 Run；新 Attempt 扣 Attempt；Runtime 真启动扣 Runtime；仅恢复原 Run 不新增 Run。停止不确定、归属、revision 和适用 deadline 仍须保留。不要一律取消预算或把所有限额改成无限。

## 5. 前两轮已修的独立错误

- 同一普通 coding Run 的 resume 被 maxRuns=1 拦截：已修，只忽略此次不新增的 Run 名额；15 项相关回归通过。
- 同计划不同检查政策的合法批准被 HostClient 当畸形响应，且 currentDecision 选中旧记录：已修；44 项审批回归通过，正式 HostClient 对 F02 返回 approved。
- 上述历史验证不覆盖本次新发现的 Feature 身份错误。不能宣称“所有阻塞已经消除”。

## 6. F02 现场快照

| 项目 | 只读核验结果 |
| --- | --- |
| Run | 3662c6a7-bea8-424e-b67c-fc5a426cf7e2，paused / restart_recovery |
| Batch | 993d95ba-cdb8-4515-a2a8-cb225f384d3c，queued，锚点 F01，目标 Run F02 |
| 编码计划 | 7 Task，均 pending；首个编码 Attempt interrupted / preflight |
| Profile | v2 confirmed，TypeScript / Electron 模块 |
| F02 审批 | valid=true / approved，查询结构正常 |
| 资源 | 未见 held/quarantined lease；恢复诊断给出 resume 动作 |
| 预算 | runs=1/1、Attempts=1/21、Runtime=0/21、无进展=0/1 |
| 截止 | 2026-11-12 19:05:00 +08:00；Run 时间上限 24 小时 |
| Task 策略时间 | workTimeoutMs=7200000；toolTimeoutMs=600000 |
| 检查 | 7 Task 均有 required 局部检查；Feature 为 p01-f02-unit |
| 主备模型 | 7 个不同 provider/model 组合均在私有生产注册表；credentialRef 形态匹配 |
| Pi 行为 | 项目 codemode=true、thinkingLevel=low；生产 runtime.json 未覆盖 execution 限额，其余使用缺省 |
| 交付 | task_and_feature、已确认 Git 身份、auto_push=true |
| 自动修复 | enabled=true，maxRepairs=3 |
| 尚未验证 | 真实认证/网络可用性；修复后的生产 resume；依赖代码实际快进后的首次启动 |

## 7. 应保留、前移与简化的边界

必须保留：项目归属、有效计划批准、CAS/幂等、DAG、前置真实交付、进程停止证据、并发资源围栏、不可变输入、真实预算结算。删除这些会制造重复模型请求、重复 Git 操作和并发写损坏。

应前移：Profile、局部测试定义、Git 身份、Runtime/provider/model 注册、认证存在性、rg/Node/Pi、文档/Skills、输入大小、worktree 可准备性。只读能发现的配置缺口应一次报告，而不是分别消耗执行/恢复尝试。

应自动处理：正常排队、受控确定性依赖集成、空闲时的工作区准备、原 Run 恢复的正确计数、已经确认的测试和提交政策复用。不能把这些常规生命周期步骤拆成人工逐次“修状态”。

需要人工：需求/设计审批策略、明确风险决定、超出已授权范围或预算、确实无法证明进程停止的情况，以及 Phase 负责人验收。正常 Feature 完成不应平白增加新的人工关卡。

实施优先级：先修 F02 恢复身份两处及对应批恢复假设；再统一生产离线 preflight 和可操作诊断；再解决 Feature 级检查摘要与资源预算语义；最后整理报告计数。不是再增加一套独立状态机。

## 8. 主要源码入口

- `packages/core/src/application/execution-preview.ts`
- `packages/core/src/application/execution-start.ts`
- `packages/core/src/application/execution-resume.ts`
- `packages/core/src/adapters/sqlite/execution-resume.ts`
- `packages/core/src/adapters/sqlite/execution-store.ts`
- `packages/core/src/application/work-scheduler.ts`
- `packages/core/src/application/task-dag.ts`
- `packages/core/src/adapters/work-execution.ts`
- `packages/core/src/adapters/sqlite/task-claim-store.ts`
- `packages/core/src/application/execution-input-prepare.ts`
- `packages/core/src/application/workspace-preparation.ts`
- `packages/core/src/adapters/fs/feature-worktree-preparer.ts`
- `packages/core/src/application/runtime-execution.ts`
- `packages/host/src/runtime/production-pi.ts`
- `packages/host/src/runtime/production-pi-runner.ts`
- `packages/core/src/adapters/work-task-verification.ts`
- `packages/core/src/adapters/sqlite/feature-closeout-context.ts`
- `packages/core/src/adapters/sqlite/task-commit.ts`
- `packages/core/src/ports/execution-budget.ts`
- `packages/core/src/ports/execution-time-limits.ts`
- `packages/core/src/ports/context-build.ts`
