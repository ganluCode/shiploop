# Harness Runtime Port 契约与 v1 边界

本接口依据固定受管输入 `phases/p09/features/f07.md` §3–5、§7 和 `phases/p09/designs/f07-migration.md` F-001。源码为 [harness-runtime.ts](harness-runtime.ts)，由 [Core 公共入口](../index.ts) 导出。F-001 交付类型、版本映射及纯校验，不改变现有 Work/Host 执行路由。

## 源 PRD 与实际基线对应

| 源需求 | 已有接口 | 本次公开契约 |
| --- | --- | --- |
| prepare/start/send | `RuntimeAdapter.start(request)`；`RuntimeExecutionService.prepare` 是纯能力预检 | `HarnessAdapter.prepare/start`；`HarnessHandle.send()`，不接受替代正文 |
| 完整输入与身份 | `RuntimeExecutionRequest`、`ExecutionIdentity`、`ExecutionInputRef` | 原样复用；不另建简化请求，不把原生 ID 作为业务身份 |
| 事件、结果、用量 | `RuntimeEvent`、`RuntimeExecutionResult`、`RuntimeUsageReport` 及各校验器 | 句柄提供 `events`、唯一 `result`、`usage()` |
| 取消和停止 | `RuntimeCancelReceipt`、`RuntimeStopEvidence`、`RuntimeHandle.stopped` | `cancel()`、`stop()` 与独立 `stopped`；不要求 PID |
| 能力与恢复 | `RuntimeAdapterDescriptor`、`RuntimeCapabilityCatalog`、`RuntimeRecoveryCatalog` | 三态 `HarnessCapabilities`；保留已有恢复证据和 Core 决策 |
| P09-1 结构化日志 | `structured-log.ts` 中 `StructuredLogger`、`StructuredLogSink`、`LogContext` | 已存在；此 Port 不写日志、不承载正文 |
| P09-2 Run 观测 | `run-observation.ts` 中 `RunObservationInput/Event`、`RUN_OBSERVATION_NODE_RULES` | 已存在 `session.started/session.finished`；此 Port 不新增发出点 |

实际基线已包含上述 P09-1/2 符号。`application/execution-progress-projection.ts` 将 Session 状态事件投影为 `session.started/session.finished`。这只是基线接口核对，不代表本次已接通 Harness 的观测链路。后续事件任务必须复核唯一发出位置，避免桥接重复发开始事件。

## 生命周期与异步失败

`prepare(request)` 只能解析、校验 Core 已批准的输入及能力，不能启动模型、工具或子进程。已有 `RuntimeExecutionService.prepare` 仍是 Core 的能力预检，不能因同名就当作适配器 prepare 已实现。`start(prepared)` 建立单次执行句柄，`send()` 才投递准备时获准的初始输入。不接受自由文本参数、追加指令或托管 Chat turn。

prepared 值保留 `RuntimeExecutionRequest` 的 project/feature/session、work identity 中的 run/task/attempt、`invocationId`、`executionVersion`、`owner.principalId/hostInstanceId`、策略、prompt/inputManifest 引用、cwd、权限、限额和恢复选择。原生 Session 信息仅通过 `nativeSession`/结果中的 `providerSessionId` 提供证据。具体 prepare 实现必须绑定准备作用域及快照；失效或身份漂移必须拒绝，不能拿另一 Attempt 的 prepared 值启动。冻结、可信解析和绑定实现属于 F-002。

方法返回 Promise；请求结构失败沿用 `StorageError(kind='validation')`，异步运行错误沿用 `RuntimeError(kind, reason)`，不能用成功回执表示抛错或未核实操作。send 回执 `{ accepted, reason }` 只表示投递是否被接受。重复 send 只可复用首次投递的回执，不得再次发送；未知投递结果不能自动重发。跨 Host 恢复不能依赖内存缓存。

四种事实独立：事件流结束、result 结算、cancel 被接受、资源停止确认。`validateHarnessLifecycle` 只核对成功操作/观察的调用次序，不执行这些操作或产生持久状态。正常顺序为 prepare → start → send；事件消费可与 result 并行。取消或失败可在 send 前结算结果；cancel/stop 或 events_end 自身都不使状态成为 terminal。终态后禁止 send，重复 result 拒绝；运行期幂等与竞争控制由后续执行层落实。Runtime `completed` 之后仍须 Core 验证，绝不等于 Task passed。

`stop()` 必须有界控制并返回独立证据，`stopped` 保留 v1 观察语义。`confirmed=false` 或证据缺失不得释放资源；SDK idle、Runner 退出、事件结束和 cancel accepted 均不能证明工具资源已停止。调用失败保留原错误，不能伪造 `confirmed=true`。

## 独立版本与显式兼容

| 版本面 | 值 | 处理 |
| --- | --- | --- |
| 新 Harness 方法契约 | `HARNESS_CONTRACT_VERSION = 2` | prepare/start 与句柄上的 send/cancel/stop/usage |
| 旧 Adapter 方法契约 | `RUNTIME_ADAPTER_CONTRACT_VERSION = 1` | 仅 start；现有注册表维持原行为 |
| 请求 Schema | `RUNTIME_EXECUTION_SCHEMA_VERSION = 1` | 复用现有严格校验 |
| 事件 Schema | `RUNTIME_EVENT_SCHEMA_VERSION = 1` | 复用现有严格校验 |
| 结果 Schema | `RUNTIME_RESULT_SCHEMA_VERSION = 1` | 复用现有严格校验 |
| 停止证据 Schema | `RUNTIME_STOP_EVIDENCE_SCHEMA_VERSION = 1` | 复用现有严格校验 |

`HARNESS_VERSION_MAPPING` 公开这些独立版本，不能将所有值机械递增成 2。取消及 send 回执沿用 `{ accepted: boolean, reason: string | null }`，没有新增 schemaVersion。

`validateHarnessAdapter({ contractVersion, adapter }, bridge?)` 只做可信对象的版本与形态校验。v2 直接校验 prepare/start；v1 必须提供 `HarnessV1Bridge`，包含原始 `source` 对象、已经装配的新版 `adapter`、source/target 契约版本和 `initialInputDelivery: 'legacy_start_on_first_send'`。source 必须与当前 v1 adapter 是同一对象，不能误桥接其他路由。校验不调用任何适配器方法或桥接工厂，不加载模块、不默认选择 Pi。

旧 Pi 的 `start` 已投递 prompt。桥接必须令 Harness prepare/start 都不调用旧 start，仅在首次 send 调用旧 start，并复用首次回执、events/result/cancel/stopped；不能 start 发一次、send 再发一次。本 Task 只固定该桥接协议和映射校验；Pi 桥接实现由 F-008 交付，生产注册和 Work/Host 消费由 F-009 接通。不能以注入对象的形态合法声称真实 Pi 一次投递已经验证。

稳定拒绝均使用既有 `RuntimeError`：

| kind | reason | 条件 |
| --- | --- | --- |
| configuration | contract_version_incompatible | 未知契约版本 |
| configuration | legacy_bridge_required | v1 缺显式桥接 |
| configuration | invalid_legacy_bridge | 桥接版本、来源或投递模式不匹配 |
| configuration | harness_method_missing | 注入适配器缺必需方法 |
| configuration | invalid_harness_capabilities | 能力声明畸形或有未知键 |
| configuration | required_capability_unavailable | 初始输入能力不能落实 |
| configuration | required_recovery_unavailable | 已选恢复来源的能力不能落实 |
| permission | required_permission_unavailable | 必需 grant 缺失、unsupported 或 unverified |
| permission | required_isolation_unavailable | 请求隔离不能落实 |
| protocol | harness_handle_invalid | 句柄缺操作、Promise 或事件流 |
| protocol | invalid_harness_lifecycle | 非法生命周期顺序 |

旧注册、恢复、Schema 和产出校验器的既有 kind/reason 保持不变。`validateHarnessSendReceipt` 复用既有取消回执的结构校验及 `protocol/invalid_accepted` 等错误；send 与 cancel 的语义仍分离。

## 能力与恢复政策

能力状态为 `supported`、`unsupported`、`unverified`，分别表示声明可落实、明确不支持和未核实，不能把后两者当成功。`assertHarnessRequirements` 先使用现有请求校验，再要求 initialInput、每项 permissions grant 和 isolation 都为 supported。其他操作若成为调用方的必需能力，也必须先检查 supported；能力声明本身不授予权限。

恢复保留 `auto/new/required`：new 不要求恢复能力；auto 无来源时可以新建，不能升级成 required；auto 已有 Core 选择的来源和 required 都要求对应 conversation/checkpoint 能力为 supported。适配器不能自行删除 source、改成 new 或另选恢复来源。三态声明不替代 `RuntimeRecoveryCatalog` 的 verified 证据、来源核验及 Core 恢复门禁；原有恢复决策继续有效。

`usage()` 是当前执行的只读快照，复用 `RuntimeUsageReport` 的 basis、input/output、cache/reasoning/provider total、coverage、accounting 等字段，与最终结果口径一致；事件快照、查询和最终累计不能重复相加。无用量返回 null，无 cost 保持 null，不填 0，不猜维度包含关系或恢复历史差值。

## 检查与后续验证范围

局部入口：`test/modules/p09/f07/t001.test.ts`，只检验公共类型、Schema、能力、生命周期顺序和显式版本映射。公共入口沿用 SDK/ORM 加载守卫回归。仅修改新增 Port 与公共导出，没有更改旧 Fake/Pi/Work/Recorder/停止恢复调用方。

保留定向回归：`test/modules/runtime/p03-6-runtime-execution-contract.test.ts`、`test/modules/runtime/runtime-capabilities.test.ts`、`test/modules/runtime/recovery/p03-3a-runtime-entry-compat.test.ts`。后续实际改动调用方时，按 F-001 设计影响链补对应 Fake、Pi、Work ExecutionService、Recorder 和停止恢复测试。

## F-004 执行控制与停止证据

实际入口为 `RuntimeExecutionService.createHarnessScope` 返回的 `HarnessSession.cancel()/stop()`，控制实现位于 `application/harness-control.ts`。同一作用域内 cancel 与 stop 各自只调用一次对应适配器方法，缓存首次回执或失败；stop 不重复调用 cancel。完成后的首次 cancel 返回 `accepted=false / execution_terminal`，已发出的 cancel 则保留首次回执。两者均不改写已确定 result。

从 scope.start 开始计入会话预算，prepare/start/send、事件读取与 usage 查询受 `limits.timeoutMs` 约束。工具预算从消费到 `tool_started` 起计，到对应 `tool_finished` 清除；适配器仍负责工具真实执行时限，Core 无法从未送达的事件推断工具启动时间。超时结果保留已观察的用量快照、耗时和事件水位，未观察项保持 null；`session_deadline` 与 `tool_timeout` 分离，晚到结果不能替换它们。清理等待不覆盖原始错误。

`HARNESS_CONTROL_WAIT_MS = 1000` 独立约束取消回执、主动停止及迭代器关闭等待。取消回执丢失拒绝为 `RuntimeError(timeout, cancel_wait_timeout)`；停止等待超时、抛错或畸形证据分别返回 `confirmed=false` 及 `stop_wait_timeout`、`stop_control_failed`。cancel 不合成取消结果或停止成功；缺少已核实停止能力时 stop 返回 `stop_capability_unknown`。兼容 `stopped` 单独观察，停止未确认后晚到证据不改写该历史事实。停止证据既不要求 PID，也不从 PID、SDK idle、Runner exit、断连或租约推导。真实本地控制继续委托适配器既有 `CommandProcessPort` 和受信身份核验，本层不发送 OS 信号。

现有 `ExecutionService` 的监督入口识别可选 `RuntimeSession.stop`，在取消之外请求停止控制；独立 `stopped` 继续交给既有结算。unknown/缺失证据保持 quarantine，不调用 workspace retention 或自动失败路由。此控制层不写 SQLite、Run、Task 或 Git。v1 行为保留；Pi v2 桥接和生产路由仍分别由 F-008/F-009 接通。

Task 局部入口：`test/modules/p09/f07/t004.test.ts`，使用可控句柄、Promise 屏障和虚拟时钟，包含真实服务包装与现有监督/结算边界的注入断言。事件校验同时接受 v1 wire payload 与带匹配 kind 的类型化 payload，拒绝 discriminator 冲突；normalized usage 与 wire usage 均沿用严格用量校验。

保留适用回归：`test/modules/runtime/p03-6-execution-stopping.test.ts`、`test/modules/runtime/p03-6-execution-uncertainty.test.ts`、`test/modules/runtime/p04-1-pi-stopping.test.ts`、`test/modules/runtime/supervised-process-stopping.test.ts` 和 `test/helpers/p03-6/stopping-fixture.ts`。这些文件混有真实资源场景，不将整个文件默认加入 Task 单元检查。

Phase 必需场景状态：`not_run`。由既有停止 fixture 和后续 F-011 场景使用临时 dataRoot、真实受监督父子进程及持久资源事实，验证结果先返回但工具仍写入时占用不释放、后继 Attempt 不启动；分别触发 deadline、Runner 崩溃、非零退出和控制通道丢失，最后必须在 finally 中独立核验父子进程及临时 Host/连接清理。局部注入断言不能充当这些真实进程或持久化证据。

真实 Pi/进程单次投递、取消/停止、SQLite 资源占用、Host 查询及 Recorder 持久化的 Phase 场景均为 `not_run`。Node 22/24/26 与 macOS 的完整兼容矩阵仍须按 Feature/Phase 政策记录，本 Task 局部通过不替代矩阵。未新增 Codex/Claude 生产路由，未调用模型；正式 Host 和正式数据根不参与本次检查。

## F-002 可信准备入口补全

`createHarnessPreparation`（`application/harness-preparation.ts`）提供可注入的通用准备边界。可信装配必须传入绑定本次 Attempt 的解析器，使用现有受限输入 reader 与 workspace authority 核对真实授权、版本、摘要和规范路径；此入口不自行访问文件、数据库、Host 环境或模型。解析器返回完整请求身份供逐项核对；准备入口再次核对同项目输入、正文 SHA-256/字节数和能力要求。

环境名白名单在构造时复制，最多64项，单值最多64KiB、总量256KiB，不继承进程环境。私有正文、实际 cwd 与环境值只保留在作用域 WeakMap；公开 prepared 仅含冻结请求与能力。适配器 start 应调用 `context(prepared, currentAuthorizedRequest)`，拒绝伪造/跨作用域/已 invalidate 的 handle 和所有请求身份、策略、输入漂移。准备后来源对象变化不改变快照。解析失败错误不透传 cause，防止凭据、owner token、数据库路径泄漏。

本补全由 `test/modules/p09/f07/t002.test.ts` 的纯注入回归验证，不将虚拟解析器测试当作真实 workspace 授权、环境传递或 OS 沙箱证据；生产 Pi 桥接与路由仍由 F-008/F-009 完成。F-007 可复用本入口构造纯内存 Fake，无需读取真实 workspace 或全局认证。
