# P09-7 F-012：Harness 契约迁移与 Node/macOS 分层验收矩阵

状态：Feature 内文档、证据索引与测试索引整理；不表示 Task、Feature、Phase 或发布验收通过。

- 固定来源：受管 `phases/p09/features/f07.md`、`phases/p09/designs/f07-migration.md` 的 F-012；requirements SHA-256 `c842523fd3ed52316a1a0f822c1843f72a38556097a7a1d574f8c27ed8157216`。
- 当前 Task：`6c54dfc9-c683-5908-9307-0f2c1537503d`（F-012）；局部入口 `test/modules/p09/f07/t012.test.ts`。
- 基线 HEAD：`f0b5ec932cb47989c5e5a34b2650753d5c2963e9`；本 Task 在该工作树上修改，正式受测 commit SHA 由 Core 提交与独立验收记录冻结。
- 正式 Host 未被重装、停止或重启；本 Task 未连接正式数据根、未打开 SQLite/Git/Host、未启动进程、未调用模型或在线 CLI。任何需要 Host 的未来执行必须使用临时 `dataRoot`。

## 1. 交付边界与完成状态

本 Task 只交付：

1. 本文的接口迁移说明、分层验收范围、Node/macOS 定向矩阵与 Phase 必需场景去重清单；
2. `docs/phases/p09/p09-7-f012-evidence.json` 的真实文件 SHA-256 与证据角色索引；
3. `test/helpers/harness-f012/matrix.ts` 与 `test/modules/p09/f07/t012.test.ts` 的纯文档/索引守护；
4. 补齐 F-008、F-009、F-011、F-012 的 Task 索引，以及 F-008/F-011 的 Phase 索引；
5. 更新 Feature Task 索引并集与 `docs/acceptance/phase-test-scope.md` 的 P09-7 导航。

没有新增兼容机制、执行器、模型路由或 Phase 测试入口；没有修改完成状态、审批、凭据或正式业务元数据。F-010 的四个 Phase 文件在当前基线不存在，本文和索引明确记为“已登记但未交付”，Phase 不得把它们当作可运行入口或通过证据。

## 2. v1 与新版入口

### 2.1 生命周期和实际导出

| 面 | 实际导出/入口 | 语义 |
| --- | --- | --- |
| 新 Harness 方法契约 | `packages/core/src/ports/harness-runtime.ts` 的 `HARNESS_CONTRACT_VERSION = 2`、`HarnessAdapter`、`HarnessHandle`，由 `packages/core/src/index.ts` 导出 | 适配器提供 `prepare`、`start`；单次句柄提供 `send`、`cancel`、`stop`、`result`、`usage`、`events`、`stopped`、可选 `nativeSession`/`recoveryRecording` |
| 旧 v1 方法契约 | `RUNTIME_ADAPTER_CONTRACT_VERSION = 1`（`packages/core/src/ports/runtime-contract-version.ts`），`RuntimeAdapter`/`RuntimeHandle` | 只有 `start(request)`；初始输入在旧 `start` 内投递 |
| 显式 v1 桥接 | `createLegacyHarnessBridge`（`packages/core/src/application/legacy-harness-bridge.ts`，Core 公共入口导出）与 `createPiHarnessBridge`（`packages/host/src/runtime/pi-work-runtime.ts`） | `HarnessV1Bridge` 的 `initialInputDelivery` 固定为 `legacy_start_on_first_send`；只有首次 `send` 调用旧 `start` |
| 可信注册 | `createStaticRuntimeRegistry`、`validateHarnessAdapter`、`validateHarnessHandle`、`validateHarnessLifecycle`、`RuntimeAdapterDescriptor`（`packages/core/src/ports/runtime-registry.ts`、`harness-runtime.ts`） | 只接受注入对象；v1 必须带显式 bridge；未知版本/重复 runtimeId/provider 漂移拒绝；句柄/生命周期纯校验不执行操作；不回退 Pi |
| 执行 scope | `createRuntimeExecutionService(...).createHarnessScope` 与 `HarnessSession`（`packages/core/src/application/runtime-execution.ts`、`harness-execution.ts`） | 在同一作用域内合并 prepare/start/send 与结果、事件、usage、终止身份；不建第二套业务状态源 |
| 可信准备 | `createHarnessPreparation`（`packages/core/src/application/harness-preparation.ts`） | 注入解析器完成输入/workspace/环境校验；公开 prepared 只含冻结请求与能力 |
| 测试入口 | `createFakeHarness`、`FAKE_HARNESS_CAPABILITIES`、`createHarnessContractScope`、`checkHarnessContract`（`packages/core/src/adapters/testing.ts`） | 纯内存、无 SDK/凭据/真实进程；契约夹具使用 `local-contract` descriptor，只用于局部检查，不证明真实 CLI 或生产路由 |

`RuntimeExecutionService.start` 对注册项统一进入执行面：存在 `entry.harness` 时使用 v2 prepare/start；v1 由显式 bridge 延迟旧 `start`。重复/未知 runtimeId、provider/model、权限或契约不兼容在适配器调用前拒绝；只注入 Fake 或外部 Adapter 时，Core 公共入口与通用 Host 装配不加载 Pi/Codex/Claude SDK。

### 2.2 Adapter 版本与生产边界

| Adapter/路由 | runtimeId | contractVersion | adapterVersion | sdkVersion | 实际入口与状态 |
| --- | --- | --- | --- | --- | --- |
| Pi 生产适配器 | `pi` | 1（v1，经显式 bridge 进入 v2） | `0.1.0` | `1.5.0` | `createPiWorkRuntimeFactory` / `createPiHarnessBridge`；保留生产 Pi 入口，真实模型与在线 CLI not_run |
| FakeRuntime | `fake` | 1（v1，测试装配显式 bridge） | `1.0`（默认；可注入） | 无 | `createFakeRuntime` / `createFakeWorkRuntimeFactory`；仅测试，不证明原生 CLI |
| FakeHarness | 无生产描述符 | Harness v2 Adapter 面 | 无 adapterVersion | 无 | `createFakeHarness`；纯内存测试入口。契约检查的 legacy 描述符使用 `local-contract` |
| Codex | 无 | 无 | 无 | 无 | 仅 `t009` 以注入测试对象验证接口；生产路由尚未接入 |
| Claude | 无 | 无 | 无 | 无 | 仅 `t009` 以注入测试对象验证接口；生产路由尚未接入 |

Pi 保留且按本次实测记录为 not_run；Codex/Claude 生产路由尚未接入。上表的 `adapterVersion`/`sdkVersion` 来自实际导出与测试，不由任务说明猜测。

### 2.3 prepare/start/send 的单次投递

- `prepare(request)` 只解析和校验已批准输入及能力，不启动模型、工具或子进程。
- `start(prepared)` 只建立本次执行句柄；不投递 prompt。
- `send()` 只投递该 Attempt 在准备阶段获批的初始输入，不接受替代正文、追加指令或托管 Chat turn。初版不提供自由文本参数。
- 相同 `projectId` + `invocationId` 的重复/并发 start 共用首次回执；相同输入摘要的重复 send 返回首次投递回执，不再发送；同身份不同摘要返回 `protocol/execution_input_conflict`；send-before-start、终态后 send、取消后 send分别返回稳定拒绝。
- v1 桥接：`prepare`/`start` 不调用旧 `start`；首次 `send` 调用旧 `start` 并记忆其结果。旧 Pi Runner 的初始 prompt 只发送一次，禁止 start 与 send 各投递一次。
- 未知启动/投递结果不得自动重发；进程内幂等只在一次可信执行作用域内有界保存，不宣称跨 Host 重启幂等。跨 Host 持久事实由既有启动恢复与 Phase 场景核对。

### 2.4 独立版本与 stable 错误码

| 版本面 | 值 | 来源 |
| --- | --- | --- |
| 新 Harness 方法契约 | `HARNESS_CONTRACT_VERSION = 2` | `harness-runtime.ts` |
| 旧 Adapter 方法契约 | `RUNTIME_ADAPTER_CONTRACT_VERSION = 1` | `runtime-contract-version.ts` |
| 请求 Schema | `requestSchemaVersion: 1` | `RUNTIME_EXECUTION_SCHEMA_VERSION` |
| 事件 Schema | `eventSchemaVersion: 1` | `RUNTIME_EVENT_SCHEMA_VERSION` |
| 结果 Schema | `resultSchemaVersion: 1` | `RUNTIME_RESULT_SCHEMA_VERSION` |
| 停止证据 Schema | `stopEvidenceSchemaVersion: 1` | `RUNTIME_STOP_EVIDENCE_SCHEMA_VERSION` |

`HARNESS_VERSION_MAPPING` 公开上述独立值，不能统一改成同一个版本号。send/cancel 回执沿用 `{ accepted, reason }`，不为方法版本机械新增 Schema 版本。

| kind | reason | 条件 |
| --- | --- | --- |
| configuration | `contract_version_incompatible` | 未知方法契约版本 |
| configuration | `legacy_bridge_required` | v1 缺显式 bridge |
| configuration | `invalid_legacy_bridge` | bridge 来源/目标版本或投递模式不匹配 |
| configuration | `harness_method_missing` | 注入适配器缺 `prepare`/`start` |
| configuration | `invalid_harness_capabilities` | 能力声明畸形/未知键 |
| configuration | `required_capability_unavailable` | initialInput 非 supported |
| configuration | `required_recovery_unavailable` | 已选恢复来源能力不可落实 |
| permission | `required_permission_unavailable` | 必需 grant 缺失/unsupported/unverified |
| permission | `required_isolation_unavailable` | 请求隔离不可落实 |
| protocol | `harness_handle_invalid` | 句柄缺操作、Promise 或事件流 |
| protocol | `invalid_harness_lifecycle` | 非法生命周期顺序 |
| protocol | `execution_input_conflict` | 同 invocation 输入摘要不同 |
| protocol | `execution_identity_conflict` | 身份/owner/代次漂移 |
| protocol | `send_before_start` / `initial_input_only` | 投递顺序或替代正文被拒绝 |
| protocol | `execution_terminal` / `execution_cancelled` | 终态或取消后投递 |
| timeout | `session_deadline` / `tool_timeout` / `cancel_wait_timeout` / `stop_wait_timeout` / `events_close_timeout` | 各等待边界独立 |
| process | `adapter_start_failed` / `adapter_send_failed` / `adapter_usage_failed` / `stop_control_failed` | 适配器异常保留原失败，不伪造成功 |
| configuration | `stop_capability_unknown` / `cancel_capability_unavailable` | 能力不足时明确拒绝，不静默降级 |

这些是 stable kind/reason；旧注册、恢复、Schema 和产出校验器的既有错误保持不变。取消接受、停止确认、事件结束与结果结算互不蕴含。

### 2.5 能力、事件顺序、usage 范围与独立停止证据

- 能力状态只有 `supported`、`unsupported`、`unverified`；后两者不能当成功。`assertHarnessRequirements` 要求 initialInput、本次每项权限和 isolation 都为 supported；恢复保留 Core 的 `auto/new/required` 政策，桥接/适配器不能自行删除 source 或升级模式。
- `events` 是单消费者、严格递增 sequence 的异步流；同流重复消费报 `protocol/events_already_consumed`，倒序/缺序列/未知 payload 按 `RuntimeEvent` 分类拒绝。事件流结束不等于结果完成，结果可以先于事件结束；`lastEventSequence` 记录最终水位，恢复不拼接旧 Attempt 序列。
- `session.started`/`session.finished` 的唯一发出位置仍是既有 `application/execution-progress-projection.ts` 投影；v1 桥接不重复发出开始事件。普通日志/节点事件只保留白名单元数据与受控摘要，不把原生 payload 直接透传。
- `usage()` 是当前执行的只读快照，与最终 `result.usage` 口径一致；保留 basis、input/output、cache/reasoning、provider total、coverage、accounting。逐事件、查询与最终累计不重复相加；缺失 usage/cost 保持 `null`，不填 0、不猜包含关系。
- `cancel()` 只表示取消请求是否被接受；`stop()` 必须执行有界控制并返回独立 `RuntimeStopEvidence`。`stopped` 保留 v1 观察语义。SDK idle、Runner exit、事件结束、PID 存在性、连接断开或 lease 到期都不能单独证明工具资源停止；`confirmed=false` 或证据缺失保持 quarantine，不释放工作区。Pi 的 stop 继续委托既有 `stopped`/进程与资源核验，不新增 OS 信号层。

## 3. 分层验收范围

| 分层 | 范围 | 入口/证据 | 本次状态 |
| --- | --- | --- | --- |
| Task 局部 | 本文档、矩阵、SHA 与索引守护 | `node packages/core/src/adapters/process/scoped-check.ts p09-f07-t012 test/modules/p09/f07/t012.test.ts` | executed，Node 22.19.0，exit 0，11 tests passed |
| Feature 门禁 | F-001～F-012 Task 索引领受信并集，加必要 typecheck/build/check:boundaries | `test/index/phases/P09/features/P09-7/feature.json` | not_run；由 Core 在全部 Task 通过后按配置执行。本 Task 单独尝试 `npm run typecheck`，exit 1，诊断均在既有文件（含 t010 缺失导出），新 F-012 文件无诊断；见第 9 节 |
| Phase 集成 | 第 5 节去重场景 + 受影响真实回归 | F-008/F-010/F-011 Phase 索引；本文第 5 节 | not_run；真实 Host/SQLite/Git/进程组合未执行 |
| CI 全仓 | release-ci、node-compatibility、全仓历史回归 | `.github/workflows/*` 配置 | not_run；仅核对配置，不触发 CI，也不以配置当运行证据 |

Task 局部只运行 `t012`。t001～t011 的既有结果不在本 Task 重跑；SHA 只证明本 Task 引用的文件身份。Feature 门禁是配置确认的合集，不是“重跑全量历史”；Phase 只执行受影响集成；全仓历史回归必须显式启用或交给 CI，不制造纯重跑全量测试的任务。

## 4. Node/macOS 定向兼容矩阵

| 版本 | package engines | Task 局部 | Feature 门禁 | Phase 真实矩阵 | CI |
| --- | --- | --- | --- | --- | --- |
| Node 22.19.0 | `^22.19.0` | executed（仅 t012） | not_run | not_run | 配置存在，not_run |
| Node 24.14.1 | `^24.14.1` | not_run（本机存在但未执行） | not_run | not_run | 配置存在，not_run |
| Node 26.7.0 | `^26.7.0` | not_run（本机未安装） | not_run | not_run | 配置存在，not_run |
| macOS 26.6.2 arm64 | `os: ["darwin"]` | executed（仅文档/索引检查） | not_run | 真实进程/跨层 not_run | macos-15 配置，not_run |

- 支持区间来自当前 `package.json` 的 `engines.node`：`^22.19.0 || ^24.14.1 || ^26.7.0`；`.nvmrc`/`.node-version` 与 `distribution-compatibility.json` 的发布基线仍为 `22.19.0`。
- `.github/workflows/node-compatibility.yml` 配置 `22.19.0`、`24.14.1`、`26.7.0` 与 `macos-15`，但没有本次运行记录；配置不是执行证据。
- 本次只在 Node 22.19.0 执行 t012；Node 24.14.1/26.7.0 的 Feature/Phase 矩阵都是 not_run。未升级本机工具链，也不以一个版本通过代替三版本通过。真实 Host/进程/跨层矩阵由 Phase 在对应版本分别执行并保存证据。

## 5. Phase 必需场景去重清单

下表合并 F-010、F-011 以及 F-001～F-009 在迁移设计中登记的 Phase 必需内容。相同 ExecutionService 路径在不同证据面（持久 SQLite、真实进程、文件副作用、Host 查询、日志扫描）仍保留独立行；复制说明文字不替代不同类别的真实证据。所有行均为 `not_run`。

| 来源 Task | 登记的 Phase 必需内容 | 合并后的场景 |
| --- | --- | --- |
| F-001 | 契约版本/能力拒绝的真实消费者核对 | `H7-NORMAL-EXECUTION`、`H7-AUTHORIZATION-ENV` |
| F-002 | 真实环境白名单、SQLite 授权事实与漂移拒绝 | `H7-AUTHORIZATION-ENV`、`H7-SENSITIVE-OBSERVATION` |
| F-003 | 真实启动预算、CAS/代次竞争与持久恢复事实 | `H7-DELIVERY-DUPLICATE-START-SEND`、`H7-FENCING-LATE-GENERATION`、`H7-FENCING-HOST-RESTART` |
| F-004 | 结果先到但工具仍运行的占用隔离与 finally 清理 | `H7-STOP-RESULT-FIRST` 等五个 unknown-stop 场景 |
| F-005 | 真实 Host 查询与持久事件水位映射 | `H7-NORMAL-EXECUTION`、`H7-RESULT-USAGE`、`H7-RECORDER-FAILURE` |
| F-006 | 真实 Artifact 发布/读取与 usage 去重 | `H7-RESULT-USAGE`、`H7-STOP-NONZERO-EXIT` |
| F-007 | 真实资源夹具；Fake 不证明原生 CLI/进程清理 | `H7-NORMAL-EXECUTION`、`H7-SENSITIVE-OBSERVATION`、`H7-DELIVERY-DUPLICATE-START-SEND` |
| F-008 | 真实受监督脚本 Runner 重放/崩溃/工具仍运行 | `H7-PI-LEGACY-BRIDGE`、`H7-FENCING-HOST-RESTART`、`H7-STOP-RUNNER-CRASH`、`H7-STOP-CONTROL-LOSS` |
| F-009 | 真实 Core/Host/SQLite/Git 闭环与无 SDK 装配 | `H7-NORMAL-EXECUTION`、`H7-FENCING-HOST-RESTART`、`H7-PI-LEGACY-BRIDGE` |
| F-010 | 正常执行、结果/用量、敏感观测、Recorder 故障 | `H7-NORMAL-EXECUTION`、`H7-RESULT-USAGE`、`H7-SENSITIVE-OBSERVATION`、`H7-RECORDER-FAILURE` |
| F-011 | 重复派发、迟到/旧代次、五种未知停止 | `H7-DELIVERY-*`、`H7-FENCING-*`、`H7-STOP-*` |

| 场景 ID | 触发条件 | 参与组件 | 预期事实 | 证据类别 | 资产与状态 |
| --- | --- | --- | --- | --- | --- |
| `H7-NORMAL-EXECUTION` | 经公开 Core/Host 授权链创建一次执行，使用临时 dataRoot、真实 SQLite/Git、loopback HostClient 与 Fake/脚本化 Runner | Core authorization、Harness Adapter、ExecutionService、Recorder、SQLite、Git、HostClient、process supervisor | session/attempt identity、状态事件、artifact SHA、recording watermark、runtime start budget、Core verification pending、Git HEAD/refs/index、获准 fixture diff | host-session-query、sqlite-snapshot-sha256、artifact-sha256、git-refs-diff、process-launch-identity、fixture-file-diff | `test/phase/p09/harness-normal-execution.test.ts`（registered_not_present）not_run |
| `H7-RESULT-USAGE` | Host Session/报告查询在结果结算后读取结果引用与 usage，并重放重复事件/用量 | Core settlement、Session query、Artifact verifier、SQLite、HostClient | 结果作用域/hash/size、usage accounting、事件水位、重复拒绝 | host-session-query、artifact-sha256、sqlite-snapshot-sha256、usage-accounting | `test/phase/p09/harness-result-usage.test.ts`（registered_not_present）not_run |
| `H7-SENSITIVE-OBSERVATION` | 在 prompt、env、模型正文、工具输出与错误中放入可识别秘密及代码标记，随后查询真实 Host/日志文件 | Runtime、Recorder、structured log、node event、Host report、Artifact store | prompt/env/model/tool/error 边界、普通日志摘要、节点事件引用 | log-file-scan、host-report-query、artifact-sha256、sqlite-snapshot-sha256 | `test/phase/p09/harness-sensitive-observation.test.ts`（registered_not_present）not_run |
| `H7-RECORDER-FAILURE` | 分别注入普通日志写入失败与 required Recorder 失败 | Recorder、ExecutionService、SQLite、HostClient、log sink | 普通日志失败只影响观测、required Recorder 阻断后继、业务事实保留、事件/用量幂等、清理证据 | sqlite-snapshot-sha256、log-file-scan、host-report-query、cleanup-record | `test/phase/p09/harness-recorder-failure.test.ts`（registered_not_present）not_run |
| `H7-DELIVERY-DUPLICATE-START-SEND` | prepare/start 已进入后由命名屏障重叠同 invocation 的 start，首次 send 中再重叠 send | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 一个真实进程、一次输入 hash/文件投递、一次预算预占、一个 Session 和结算 | process-launch-identity、sqlite-snapshot-sha256、fixture-file-diff、cleanup-record | `test/phase/p09/harness-faults.test.ts` `[case:duplicate-start-send]`（present）not_run |
| `H7-DELIVERY-CANCEL-COMPLETE` | cancel 与 complete 在同一命名屏障释放，并允许迟到取消 | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 只有一个有效结算、已知用量保留、迟到取消不覆盖结果 | process-launch-identity、sqlite-snapshot-sha256、usage-accounting、cleanup-record | `test/phase/p09/harness-faults.test.ts` `[case:cancel-complete]`（present）not_run |
| `H7-FENCING-LATE-GENERATION` | 暂扣旧事件和结果，既有 startup store 提交 fencing 后释放迟到通知 | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 旧代次事实拒绝、当前状态/预算不变、隔离保留 | sqlite-snapshot-sha256、host-session-query、process-launch-identity | `test/phase/p09/harness-faults.test.ts` `[case:late-generation]`（present）not_run |
| `H7-FENCING-HOST-RESTART` | 独立停止旧写入者后关闭并重新打开两次临时 Host/Client | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 新注册项无旧进程内缓存、持久预算保留、不重发 prompt、无二次副作用 | sqlite-snapshot-sha256、host-session-query、process-launch-identity、fixture-file-diff | `test/phase/p09/harness-faults.test.ts` `[case:host-restart]`（present）not_run |
| `H7-STOP-RESULT-FIRST` | 受监督子进程写入后先发布 completed 结果，工具仍在写入 | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 工具仍写入、持久租约隔离、后继认领拒绝、completed 不是停止证明 | sqlite-snapshot-sha256、fixture-file-diff、process-launch-identity、cleanup-record | `test/phase/p09/harness-faults.test.ts` `[case:result-first]`（present）not_run |
| `H7-STOP-NONZERO-EXIT` | 子进程写入屏障后父 Runner 真实 exit(7)，子进程继续写入 | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 父退出、子仍写入、失败/部分记录保留、非零退出不被成功文本覆盖 | process-launch-identity、sqlite-snapshot-sha256、fixture-file-diff、host-session-query | `test/phase/p09/harness-faults.test.ts` `[case:nonzero-exit]`（present）not_run |
| `H7-STOP-TIMEOUT` | 真实 CommandProcess 超时且 Runtime 停止证据不可取得 | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | timed_out 与部分用量保留、隔离保留、不自动退款 | sqlite-snapshot-sha256、host-session-query、usage-accounting、cleanup-record | `test/phase/p09/harness-faults.test.ts` `[case:timeout]`（present）not_run |
| `H7-STOP-RUNNER-CRASH` | 父 Runner 被真实 SIGKILL，受监督子进程继续写入 | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 父退出、子仍写入、信号保留、Runner exit 不是资源停止 | process-launch-identity、fixture-file-diff、sqlite-snapshot-sha256、cleanup-record | `test/phase/p09/harness-faults.test.ts` `[case:runner-crash]`（present）not_run |
| `H7-STOP-CONTROL-LOSS` | 脚本 Runner 关闭实际 loopback 控制连接及 stdout/stderr，控制回执丢失而工具仍活跃 | Harness、ExecutionService、Recorder、SQLite、CommandProcessPort、HostClient、Git | 控制失联与活跃工具记录、未知停止与隔离保留 | process-launch-identity、log-file-scan、sqlite-snapshot-sha256、cleanup-record | `test/phase/p09/harness-faults.test.ts` `[case:control-loss]`（present）not_run |
| `H7-AUTHORIZATION-ENV` | 真实环境白名单解析与真实 SQLite 授权快照核对；注入身份漂移和跨项目引用 | Core authorization、trusted preparation、SQLite、HostClient、Artifact reader | 仅获准环境生效、秘密不序列化、授权快照绑定 Attempt、跨项目/漂移拒绝 | sqlite-snapshot-sha256、host-report-query、log-file-scan、artifact-sha256 | `test/modules/runtime/p03-6-vertical-integration.test.ts`、`test/modules/runtime/p04-2-runtime-access.test.ts`（existing_regression）not_run |
| `H7-PI-LEGACY-BRIDGE` | 真实受监督脚本 Runner 上重放同一请求、崩溃父进程并保留仍运行的工具 | Pi v1 adapter、explicit v1 bridge、ExecutionService、Recorder、SQLite、CommandProcessPort | 重放不新增进程、崩溃保留事件/usage、工具仍运行保持 unknown、原生 Session 仅证据 | process-launch-identity、host-session-query、sqlite-snapshot-sha256、fixture-file-diff | `test/modules/runtime/p04-1-pi-composition.test.ts`、`test/modules/runtime/p04-1-pi-stopping.test.ts`（existing_regression）not_run |

`H7-AUTHORIZATION-ENV` 与 `H7-PI-LEGACY-BRIDGE` 当前复用既有真实回归文件；它们没有专门的 F-002/F-008 Phase 入口文件，Phase 执行时必须核对所选 case 实际覆盖并补充缺失证据，不能仅凭索引存在记 passed。

## 6. 证据类别、SHA 与真实索引

证据类别是不同的观察面，不能拿说明文字或另一类通过结果替代：

| 证据类别 | 含义 |
| --- | --- |
| `host-session-query` | 实际 loopback HostClient Session/报告查询结果，不是注入对象或测试帮助函数的返回值 |
| `host-report-query` | 通过实际 HostClient 读取 Session 报告/诊断投影，核对安全摘要、引用作用域与缺失字段 |
| `sqlite-snapshot-sha256` | 关闭前 SQLite serialize 的数据库快照、SHA-256、预算/代次/租约/结算行事实 |
| `artifact-sha256` | 授权正文制品的 artifactId、attempt scope、SHA-256 与字节数，由独立 reader 复核 |
| `git-refs-diff` | 临时仓库 HEAD、refs、index 与 tracked diff；未授权改动必须不存在 |
| `process-launch-identity` | launchId/PID/PGID/启动次数与 OS 进程清点，父子进程分别核对 |
| `log-file-scan` | 普通日志、节点事件与错误文件的逐项扫描；原始秘密和代码标记不得出现 |
| `fixture-file-diff` | 仅获准 fixture 文件的预期差异；其他工作树改动必须为空 |
| `cleanup-record` | 独立停止、进程组消失、Host/client/database 关闭与 finally 清理记录 |
| `usage-accounting` | usage basis/coverage/cumulative 范围、逐事件与最终结果去重、缺失保持 null |

完整证据索引为 `docs/phases/p09/p09-7-f012-evidence.json`：登记 requirements SHA、契约/Adapter 版本、Node/macOS 矩阵、分层状态、F-010 未交付资产，以及 53 个真实文件路径的 SHA-256。`test/modules/p09/f07/t012.test.ts` 逐项重新计算并核对，不接受手写摘要或未来提交 SHA。

<!-- F012-TEST-SHA:START -->
| 文件 | 角色 | SHA-256 |
| --- | --- | --- |
| `test/modules/p09/f07/t001.test.ts` | F-001 公共 Harness 类型、Schema、能力、生命周期与显式 v1 桥接映射 | `a067ecc97f85d9277044ca05daa8da53e2c41de6293a0358722199d5e9ebd5aa` |
| `test/modules/p09/f07/t002.test.ts` | F-002 通用 Work 访问绑定、可信准备与冻结/脱敏边界 | `c8f5ba01a2deb483bfdbef29e45b6ab32f3e147528de247bd7a0ca91c8ea54d0` |
| `test/modules/p09/f07/t003.test.ts` | F-003 prepare/start/send 单次投递、并发重入、失败冲突与取消竞争 | `3c4d1ba2b18f49ec8f14f5f283dd82da43e6c2277f64b43cda1ef9b62eacad0b` |
| `test/modules/p09/f07/t004.test.ts` | F-004 cancel/stop 幂等、超时、usage/watermark 与独立停止证据 | `1b491918fe76b44511735fb9e579cc9678cc1355b915cbf860268af1b41c92d5` |
| `test/modules/p09/f07/t005.test.ts` | F-005 Runtime 事件边界与未知 payload 诊断拒绝 | `f1b9c72f09edf87c84484389aa9a395d9704f89ba53159c174dc054c95735210` |
| `test/modules/p09/f07/t006.test.ts` | F-006 usage 只读快照与最终结果口径一致 | `16a5e1ff22bc6c99ee3bb6d109463cfe851b139d24d30cdd7a665f148bc6e945` |
| `test/modules/p09/f07/t007.test.ts` | F-007 纯内存 Fake Harness 与可注入 Adapter 契约检查 | `c844707c04ce5d1c45755feb309ccdee735e57b549e3b384bd0f1d9bfd5841d0` |
| `test/modules/p09/f07/t008.test.ts` | F-008 Pi v1 显式桥接与首次 send 单次投递 | `14ca98802d7d5f01b94a20935e2d2f9915356d8d0aa4ef910b9fdb4ab3a673db` |
| `test/modules/p09/f07/t009.test.ts` | F-009 可信注册、Work/Host 装配、无 SDK 加载与 Codex/Claude 注入边界 | `03d06cab003da52338db216a99ee55798bd03ff84e214d5df60e8a1ff566d6aa` |
| `test/modules/p09/f07/t010.test.ts` | F-010 正常执行/观测场景的纯装配检查 | `e3406eb8f86f4323b4bf39c80489548e0583b1870f317fd74a6113eabad9dd55` |
| `test/modules/p09/f07/t011.test.ts` | F-011 故障场景、命名屏障、fencing/隔离/清理辅助器 | `7231fc5f629f63abf64f2e8f505c995617e72cee10791b80fafedf4370053858` |
| `test/modules/p09/f07/t012.test.ts` | F-012 文档、版本矩阵、去重场景、SHA 与真实索引守护 | `b83b181b6cea111d738d401367ef38669b6b21f7fb306bbd9c2f25f3a3305bcb` |
| `test/phase/p09/harness-faults.test.ts` | F-011 Phase 必需入口；本 Task 不执行 | `7a7d3f156e858a0b9cadaa5ae28b156928340331bd4512d9285b01db07008462` |
| `test/helpers/harness-f010/scenarios.ts` | F-010 Phase 场景/证据纯数据夹具 | `cad59604d9a2d997170a4c0b768740597589f58691b62a444b28b52385c2ec96` |
| `test/helpers/harness-faults/scenarios.ts` | F-011 故障场景/屏障纯数据夹具 | `b68159e0e13bb9a6f36f713b7b2b0e03047de6c49a277fb50306a905a53a26cb` |
| `test/helpers/harness-faults/phase-fixture.ts` | F-011 Phase 真实资源装配入口 | `a1f8d13f99e8ec4e01a5da368296ace1d51fcb50bd015ea476f54eb5c9eb3484` |
| `test/helpers/harness-faults/writer.mjs` | F-011 离线受监督父子 Runner | `80d9a78a15bea670a63c5164dbbc5db103f5e94f5e26b07b4f4242c7d99c928f` |
| `test/helpers/p03-6/stopping-fixture.ts` | 既有停止/恢复真实资源夹具 | `866e277119bf295fd58aca6f15bf4d8ebcbed24970d55547d184381a161bc6c0` |
| `test/helpers/p03-6/input-binding-fixture.ts` | 既有输入绑定/授权真实资源夹具 | `192881b6a61af0dda829988d95b54cc86e4b410c59fdae5cebe38f12e087ac71` |
| `test/helpers/process-matrix.ts` | OS 进程清点与有界条件等待辅助器 | `028a0facd79357c80a480f961d687799a4ab4b2074fe7b27e3c0c1de4c6ef08c` |
<!-- F012-TEST-SHA:END -->

### 6.1 未交付资产

以下四个 F-010 Phase 入口由 `test/index/phases/P09/features/P09-7/f010-phase-integration.json` 登记，但当前基线不存在对应文件。它们不是可运行入口，Phase 必须先补交付资产；不得把它们记为 passed：

- `test/phase/p09/harness-normal-execution.test.ts`（registered_not_present）
- `test/phase/p09/harness-result-usage.test.ts`（registered_not_present）
- `test/phase/p09/harness-sensitive-observation.test.ts`（registered_not_present）
- `test/phase/p09/harness-recorder-failure.test.ts`（registered_not_present）

F-011 的 Phase 入口 `test/phase/p09/harness-faults.test.ts` 实际存在，仍为 not_run。F-008 的真实 Pi 场景由 `test/index/phases/P09/features/P09-7/f008-phase-integration.json` 登记到既有 `test/modules/runtime/p04-1-pi-composition.test.ts` 与 `test/modules/runtime/p04-1-pi-stopping.test.ts`，仍为 not_run。

### 6.2 Task/Feature/Phase 索引

- Feature 并集：`test/index/phases/P09/features/P09-7/feature.json` 登记 F-001～F-012；本次补齐 `test/index/phases/P09/features/P09-7/tasks/F-008.json`、`F-009.json`、`F-011.json`、`F-012.json`。
- Task 局部：`test/index/phases/P09/features/P09-7/tasks/F-012.json` 只登记 `test/modules/p09/f07/t012.test.ts`（all=true, unit）。
- Phase：`test/index/phases/P09/features/P09-7/f010-phase-integration.json`（四个资产 not present）、`f011-phase-integration.json`（真实入口 not_run）、`f008-phase-integration.json`（真实 Pi 场景 not_run）。
- 既有 F-001～F-007、F-010 的 Task 索引保持原文件路径；未用通配符或猜测文件替换。

## 7. Pi 保留与 Codex/Claude 授权边界

- Pi 保留：生产 Pi 入口仍是 `createPiWorkRuntimeFactory` / `createPiHarnessBridge`（`packages/host/src/runtime/pi-work-runtime.ts`，由 Host Runtime 公共出口导出）；v1 描述符为 `runtimeId: pi`、`contractVersion: 1`、`adapterVersion: 0.1.0`、`sdkVersion: 1.5.0`。本次未调用真实 Pi 模型或在线 CLI，生产 Pi 实测为 not_run。
- Codex/Claude 生产路由尚未接入：`t009` 只把 Codex/Claude 作为受信注入测试对象验证接口；生产注册/装配没有 `codex`/`claude` 配置或路由，`registry.resolve('codex')`/`resolve('claude')` 不存在。禁止把 Fake 或注入对象通过结果标为生产接入。
- 真实模型调用、在线 CLI、认证/凭据与真实 Pi live 验收归 P09-13 单独授权；本 Task 没有发起，也没有给出未经证实的生产命令。
- 负责人确认仍为 pending；既有 Feature/Phase/CI 门禁保持不变。本 Task 不修改完成状态、审批、凭据或正式业务元数据，不以文档/索引/局部测试替代负责人签署。

## 8. 本次最终 diff 影响与真实索引

| 文件 | 类型 | 影响 |
| --- | --- | --- |
| `docs/phases/p09/p09-7-f012-migration-acceptance.md` | 新增文档 | 迁移说明、分层矩阵、场景去重清单与未运行状态 |
| `docs/phases/p09/p09-7-f012-evidence.json` | 新增证据索引 | 契约/Adapter 版本、Node/macOS 矩阵、53 个文件 SHA-256 |
| `test/helpers/harness-f012/matrix.ts` | 新增测试辅助器 | 纯数据场景矩阵/证据类别/必需路径；无 I/O |
| `test/modules/p09/f07/t012.test.ts` | 新增 Task 局部测试 | 实际导出、版本、SHA、场景、索引与文档守护 |
| `test/index/phases/P09/features/P09-7/feature.json` | 修改索引 | Task 并集补齐 F-008/F-009/F-011/F-012 |
| `test/index/phases/P09/features/P09-7/tasks/F-008.json` | 新增索引 | F-008 Task 局部测试入口 |
| `test/index/phases/P09/features/P09-7/tasks/F-009.json` | 新增索引 | F-009 Task 局部测试入口 |
| `test/index/phases/P09/features/P09-7/tasks/F-011.json` | 新增索引 | F-011 Task 局部测试入口 |
| `test/index/phases/P09/features/P09-7/tasks/F-012.json` | 新增索引 | F-012 Task 局部测试入口 |
| `test/index/phases/P09/features/P09-7/f008-phase-integration.json` | 新增 Phase 索引 | 真实 Pi Runner 场景，not_run |
| `test/index/phases/P09/features/P09-7/f011-phase-integration.json` | 新增 Phase 索引 | 真实故障入口，not_run |
| `docs/acceptance/p09-7-f010-normal-observation-scenarios.md` | 修改说明 | 标明四个 F-010 Phase 资产当前未交付，索引不得当作可运行入口或通过证据 |
| `docs/acceptance/p09-7-fault-scenarios.md` | 修改说明 | 登记 F-011 Phase 索引路径并保持 not_run |
| `docs/acceptance/phase-test-scope.md` | 修改导航 | 登记 P09-7 分层范围文档；不改变既有门禁语义 |

没有修改生产源码、迁移、锁、Git/worktree、预算/结算、Recorder、Host 启动或模型路由。F-010 的四个 Phase 文件未创建，是 Phase 集成的已知缺口，不是本 Task 的通过项。

## 9. 未运行项与证据边界

- Task 局部：只有 t012 executed；t001～t011 与任何历史回归未在本 Task 重跑。临时 tsconfig 仅包含 `t012.test.ts` 与 `matrix.ts`，`tsc -p` exit 0；检查后已删除临时配置，这不是 Feature 门禁。
- Feature 门禁：task union、typecheck/build/check:boundaries 均未作为完整门禁执行；本 Task 单独尝试 `npm run typecheck`，exit 1。诊断位于既有 `test/modules/p09/f07/t006.test.ts`、`t007.test.ts`、`t010.test.ts`、`test/modules/runtime/p04-1-pi-composition.test.ts`、`production-pi-runner.test.ts` 及若干 host fixture；其中 t010 的 `assertEvidenceEnvelope` 缺失导出会使 F-010 Task 局部入口直接失败。新 F-012 的 `t012.test.ts` 与 `matrix.ts` 未出现在诊断中；这不构成 Feature 门禁结果，也未被本文当作通过。
- Phase 集成：15 个去重场景全部 not_run；F-010 四个资产未交付；F-008/F-010/F-011 Phase 索引均 not_run；真实 Host/SQLite/Git/进程、重启、停止清点和 finally 清理未执行。
- Node 22/24/26 与 macOS：只有 Node 22.19.0 的 t012 与 macOS 26.6.2 的文档检查执行；三个版本的 Feature/Phase 矩阵、真实进程和跨层场景全部 not_run；未升级本机工具链。
- CI 全仓、release-ci、node-compatibility、真实模型、在线 CLI、Codex/Claude 生产接入、负责人确认：全部 not_run 或 pending。

本文件、evidence JSON 和 t012 通过只说明文档引用、矩阵与索引一致；不等于真实模型、真实进程、Phase 集成、Feature 门禁、CI 全仓或 Task/Feature 验收通过。

### P09 集成后的源码索引更新

本次仅更新受测文件的源码摘要；原 Task 局部执行记录保持历史含义，不代表当前合并结果已通过 Feature、Phase、CI 或真实模型验收。旧摘要保存在索引的 sourceInventoryHistory 中。
