# P09-9 F-011：Codex Adapter 能力边界、诊断与分层验收交接

状态：交接说明。只记录工作区已有实现、已登记的测试资产和未运行边界；不表示 Task、Feature、Phase、P09-13 或发布验收成立，也不授予模型调用、凭据使用、阶段签署或 Git 交付权限。

- 固定来源：受管 `phases/p09/designs/f09-migration.md` 的 F-011 与 `phases/p09/features/f09.md`；requirements SHA-256 `75f63dd51018a028d8764978e5d19a4f2e7bcfdf25a3c30565c54ea49f507d6f`。
- 当前 Task：`065340de-925d-5d86-80a8-f2ea1a47ab9e`（F-011）；局部入口 `test/modules/p09/f09/t011.test.ts`。
- 基线与交接：本 Task 的输入基线 HEAD 为 `fde689bc4067edbb6dd942570c39cc21e6847364`。最终受测 SHA 由 Core 的正式 Task/Feature 提交冻结；本文不把当前工作树状态当作验收 SHA。
- 运行边界：未重装、停止或重启正式 Host；未连接正式数据根、SQLite 或 Git 交付；未启动 Codex CLI、未调用真实模型、未使用凭据。任何后续真实 Host 执行必须使用临时 dataRoot 与独立 SQLite/发现/锁。

## 1. 实际实现入口与公开导出

| 面 | 真实文件/入口 | 公开导出或职责 | 状态 |
| --- | --- | --- | --- |
| Host Runtime 出口 | `packages/host/src/runtime/index.ts` | 导出 `createCodexAdapter`、`createCodexWorkRuntimeFactory`、`createCodexPreparation`、`createCodexPreflight`、`CODEX_PROTOCOL_CAPABILITIES`、`CODEX_UNVERIFIED_CAPABILITIES`、`CODEX_RECOVERY_CAPABILITIES` 及对应类型 | 已实现 |
| 能力预检 | `packages/host/src/runtime/codex-capabilities.ts` | 精确版本检查、初始输入/JSONL/认证要求、冻结能力快照、保守能力常量 | 已实现；真实探测为 unverified |
| 准备转换 | `packages/host/src/runtime/codex-preparation.ts` | 固 cwd、argv 数组、显式环境、stdin、限额、原生安全投影与认证/配置隔离核验 | 已实现（可信装配注入） |
| 协议解码/投影 | `packages/host/src/runtime/codex-runner-protocol.ts` | `CodexJsonlDecoder`、`createCodexEventProjector`；仅模块内使用，不是 Host 公共导出 | 已实现（离线契约） |
| Adapter 生命周期 | `packages/host/src/runtime/codex-adapter.ts` | `createCodexAdapter`：prepare/start/send、单 invocation admission、事件/结果/usage、cancel/stop 映射 | 已实现（进程内作用域） |
| 静态装配 | `packages/host/src/runtime/codex-work-runtime.ts` | `createCodexWorkRuntimeFactory`：绑定 P09-7/P09-8 可信服务并注册 `runtimeId: codex` | 已实现（显式 opt-in） |
| 恢复映射 | `packages/host/src/runtime/codex-recovery.ts` | `CodexRecoveryOptions`/`CodexRecoveryLease` 与 `prepareCodexRecovery`；消费 Core 恢复决定并生成既有 `RuntimeRecoveryRecording` | 已实现（脚本/注入证据） |
| 协议调查 | `packages/host/src/runtime/codex-protocol.md` | 帮助核对参数、兼容策略、合成样本与未验证声明 | 文档 |
| Pi 默认入口 | `packages/host/src/runtime/pi-work-runtime.ts` | `createPiWorkRuntimeFactory` 保持原导出和默认装配规则 | 未修改 |

`runtimeId: codex` 与 `contractVersion: 2` 由可信调用方在 `RuntimeAdapterDescriptor` 中提供，Host 没有导出虚构的 `CODEX_RUNTIME_DESCRIPTOR` 常量。`adapterVersion: 1.0.0`、`sdkVersion: 0.155.1` 来自实际导出的 `CODEX_RECOVERY_CAPABILITIES`；本文不把调用方描述符写死为未存在的导出。

## 2. 兼容 CLI 版本与协议来源

- 版本策略：只接受精确 `0.155.1`。缺失版本返回 `configuration/codex_version_unknown`；其他版本返回 `configuration/codex_version_incompatible`；未安装返回 `missing_runtime/codex_cli_missing`。扩展版本必须另行核对，不能从帮助输出推断。
- 已核对来源：`codex --version` 的只读帮助检查为 `codex-cli 0.155.1`；`codex exec --help` 提供 `--json` JSONL、stdin（缺省 prompt 或 `-`）、`-C` 工作根、`--sandbox`（`read-only`/`workspace-write`/`danger-full-access`）与 `--ignore-user-config`；`resume` 帮助支持显式 Session ID、stdin、JSONL 和忽略用户配置，但没有与 exec 相同的 `-C`/sandbox 参数表。
- 协议证据边界：当前没有经核对的本机原生事件类型定义，也没有真实模型运行。已验证的原生事件集合为空；离线 JSONL 样本是合成测试数据。`CODEX_PROTOCOL_CAPABILITIES.events` 为 `unverified`，不能把帮助输出或自制样本当作真实协议、认证或 sandbox 证据。
- 禁止路径：不使用 `--last`、全局最近会话、模型提供的任意原生 Session 路径或供应商私有数据库作为业务事实。

## 3. 认证、环境与配置隔离

- 认证来源只来自 P09-8 已批准的工作访问绑定：`workAccess.authentication.status` 必须为 `ready`，原生验证器必须证明认证来源绑定。缺失或未 ready 返回 `configuration/codex_profile_unavailable`；预检认证不足返回 `authentication/codex_authentication_unavailable`。
- 配置隔离由可信 `verifyNative` 独立证明：必须确认配置/MCP/插件/规则隔离、认证来源绑定和命令 hook 已加载；任一缺失、绑定回显不一致或 `resume` 未证明 `recoveryBound`，统一拒绝 `permission/codex_native_not_verified`。
- 启动参数包含 `--ignore-user-config`，但认证仍可能使用本机登录引用；Adapter 不修改全局 Codex 配置、不复制认证材料、不创建明文凭据、不读取或输出真实私有认证路径。隔离 CODEX_HOME 后复制认证材料不是可接受的兼容兜底。
- 环境只来自 P09-8 显式授权映射，不展开继承 Host 环境；不传递 owner token、Core 数据库位置或敏感值。准备阶段不启动 CLI、模型或工具进程。

## 4. Sandbox 与命令控制边界

- 隔离模式只接受 `trusted_project` 与 `read_only`；其他模式拒绝 `configuration/codex_profile_unavailable`。`exec` 使用 `--sandbox workspace-write`（trusted_project）或 `--sandbox read-only`，不使用绕过审批或 sandbox 的参数兜底。
- Core 执行前命令判断由 P09-8 原生安全投影与可信 hook 落实；无法证明命令拦截、hook、认证绑定或配置隔离时必须拒绝，不能把 sandbox 当作 Core 授权。`trusted_project` 是受信项目模式，不是强 OS 沙箱；本文不宣称 checkpoint 或强 OS 沙箱能力。
- 启动使用 argv 数组、无 shell、固定可执行文件身份、固定 cwd、冻结模型/Provider、有限 stdin/输出/超时；prompt 正文只经受控 stdin 投递，不进入 argv、普通日志或 shell。
- `resume` 与 `exec` 分别核验：`resume` 不借用 exec 的 `-C`/sandbox 参数作为证据，原生验证器必须独立证明有效 cwd、sandbox、配置、认证与来源档案可落实。实际原生隔离、hook 与进程树仍为 unverified。

## 5. 稳定错误与诊断

公开诊断只包含稳定 kind/reason 和白名单元数据，不包含可执行文件路径、认证路径、prompt、代码或凭据正文。错误 kind 使用既有 `missing_runtime`、`configuration`、`authentication`、`permission`、`protocol`、`process` 分类；监督通道错误沿用 P09-8 的 `CommandProcessError`，不重新分类。

| 阶段 | kind | 稳定 reason |
| --- | --- | --- |
| 预检 | missing_runtime | `codex_cli_missing` |
| 预检 | configuration | `codex_version_unknown`、`codex_version_incompatible` |
| 预检 | configuration | `required_capability_unavailable` |
| 预检 | authentication | `codex_authentication_unavailable` |
| 准备 | configuration | `codex_preparation_invalid`、`codex_profile_unavailable`、`codex_process_input_limit`、`codex_process_limit` |
| 原生核验 | permission | `codex_native_not_verified` |
| 装配 | configuration | `codex_factory_invalid`、`codex_scope_bound_invalid` |
| Adapter | protocol | `codex_work_required`、`codex_stale_execution`、`codex_invocation_conflict`、`codex_initial_input_only`、`codex_execution_terminal`、`codex_prepared_input_drift`、`codex_unknown_frame`、`codex_native_session_invalid`、`codex_native_session_conflict` |
| Adapter | protocol | `codex_recovery_native_identity_missing`、`codex_recovery_event_identity_missing`、`codex_recovery_event_identity_conflict`、`codex_event_after_terminal`、`codex_event_backpressure` |
| Adapter | protocol | `codex_output_failed`、`codex_output_incomplete`、`codex_process_exit`、`codex_missing_terminal`、`codex_native_failure`、`codex_recording_gap`、`codex_consumer_closed` |
| Adapter | process | `codex_invocation_capacity`、`codex_process_lost`、`codex_start_unknown`、`codex_start_<CommandProcessError.reason>` |
| JSONL 解码 | protocol | `invalid_limits`、`output_limit`、`line_limit`、`queue_backpressure`、`invalid_json`、`truncated_line` |
| P09-7 共用 | configuration/permission | `required_recovery_unavailable`、`required_permission_unavailable`、`required_isolation_unavailable` |
| 恢复 | configuration | `codex_checkpoint_unsupported`、`codex_recovery_source_unavailable`、`codex_source_identity_mismatch`、`codex_source_not_unfinished`、`codex_source_stop_unconfirmed` |
| 恢复 | configuration | `codex_writer_not_exclusive`、`codex_recovery_archive_corrupt`、`codex_recovery_authority_changed`、`codex_recovery_rejected`、`codex_recovery_tool_state_unknown` |
| 恢复 | configuration | `codex_recovery_model_mismatch`、`codex_recovery_version_incompatible`、`codex_recovery_native_identity`、`codex_recovery_boundary_invalid` |

终态规则：统一结果 terminal 只使用 `completed`、`failed`、`timed_out`、`cancelled`；退出码零但缺终态、截断流、记录缺口、未知终态或协议失败都不能变成 `completed`；非零退出或信号退出不能被子进程成功正文覆盖。`cancel` 接受、Runtime 结果与独立停止证据互不蕴含，Adapter 不自行判定 Task passed、不释放租约或删除目录。

## 6. commandId / invocationId / providerSessionId 映射

- `commandId` 是 Core 写命令幂等键，由 Core 命令回执链持久保证；它不在 `RuntimeExecutionRequest` 中，Adapter 不生成、不比较、也不把它当作执行身份。
- `invocationId` 是获准执行键；Adapter 只在可信执行作用域内以它在有界内存表中占住 admission，相同 preparation 摘要重入共享句柄，摘要冲突返回 `protocol/codex_invocation_conflict`。该表不提供跨 Host 重启或持久 `commandId` 幂等保证。
- `providerSessionId` 是 Codex 原生 Session 运行证据，来自已校验的 `thread.started` 或恢复来源；它不重开旧终态 Attempt、不重置预算、不重放不确定工具操作，也不进入公开 Session 投影。
- 三者不要求相同，不能强制设成同一个字符串；同一 `commandId` 如何复用同一获准执行由 Core 回执链保证，不由 Adapter 缓存替代。

## 7. 恢复边界与拒绝原因

入口为 `createCodexPreparation` 的可选 `recovery.resolve`，类型从 Host Runtime 出口导出为 `CodexRecoveryOptions`/`CodexRecoveryLease`；决定和来源水位通过既有 `HarnessHandle.recoveryRecording` 交给 Recorder。Core 的 `auto`/`new`/`required` 政策与来源授权是权威，Adapter 不新建租约、不重开旧 Attempt、不修改预算。

合法续接必须同时满足：同一未完成 Task、获准来源项目/Attempt、不可变档案引用与摘要、匹配的原生 Session 身份、`codex-rollout/0.155.1` 格式、模型/Provider 一致、旧写入者停止已独立确认、工作区允许且独占写入租约绑定新 invocation。不同 Task 默认新会话；`auto` 只有在 Core 明确给出 new 决定时才新建，`required` 不接受降级，Adapter 不擅自切模型或使用 `--last`。

拒绝原因：`codex_checkpoint_unsupported`（checkpoint 恢复不支持）、`codex_recovery_source_unavailable`、`codex_source_identity_mismatch`、`codex_source_not_unfinished`、`codex_source_stop_unconfirmed`、`codex_writer_not_exclusive`、`codex_recovery_archive_corrupt`、`codex_recovery_authority_changed`、`codex_recovery_rejected`、`codex_recovery_tool_state_unknown`、`codex_recovery_model_mismatch`、`codex_recovery_version_incompatible`、`codex_recovery_native_identity`、`codex_recovery_boundary_invalid`。未知停止、跨项目来源、坏档案、格式不兼容、原生身份漂移、并发写入或必需安全约束无法落实时均拒绝，并保留明确原因。

`CODEX_RECOVERY_CAPABILITIES` 声明：`conversationResume`、`nativeHistory`、`nativeFork` 为 `unverified`；`executionRecovery`（checkpoint/工具副作用断点）与 `modelSwitchOnResume` 为 `unsupported`。对话续接不是工具副作用断点恢复；历史成功消息不能完成当前执行。仅本次新增调用计入用量，缺少可验证基线时为 partial/unknown。真实 CLI 原生续接、格式解析与单写入者证据留给 P09-13，当前为 not_run。

## 8. 已实现 / unsupported / unverified

| 状态 | 范围 |
| --- | --- |
| 已实现（局部/离线契约） | 精确版本预检；argv/stdin/环境/限额准备；JSONL 解码与事件投影；终态/退出/错误归一化；prepare/start/send 与单 invocation admission；取消请求与未知停止证据；静态 Codex 工厂注册；恢复决定映射与记录边界；fake CLI 协议替身与 Phase 证据辅助器 |
| unsupported | checkpoint/工具副作用断点恢复（`executionRecovery`）；resume 时切换模型/Provider（`modelSwitchOnResume`）；强 OS 沙箱能力声明；`danger-full-access` 兜底；任意 prompt 路径、Chat 追加消息、`--last`/全局最近会话 |
| unverified | 真实 CLI 版本行为（仅帮助核对）；真实认证来源与可用性；native sandbox/命令拦截/hook 实际生效；原生 JSONL 事件协议；真实 cancel/stop 进程树与孤儿清理；真实结构化 usage；原生续接格式、事件身份与单写入者；Node 22/24/26 与 macOS 真实矩阵；Phase 真实进程/Git/SQLite/Host；P09-13 真实 CLI/模型 smoke |

## 9. 四层验收清单

| 层级 | 真实受信入口 | 范围 | 状态 | 证据要求 |
| --- | --- | --- | --- | --- |
| Task 局部检查 | `test/index/phases/P09/features/P09-9/tasks/F-011.json`；`test/modules/p09/f09/t011.test.ts` | 文档/索引/导出名/范围一致性；不重跑重量矩阵 | executed（Node v22.19.0，darwin arm64；exit 0；5 tests passed） | 检查键 `p09-f09-t011`、命令、exit code、Node/平台、实际用例数 |
| Feature 测试并集 | `test/index/phases/P09/features/P09-9/feature.json` | F-001～F-011 的 `t001`～`t011` unit 文件并集；由 Core 在全部 Task 后按配置执行 | not_run | Feature 门禁命令、exit code、Node/平台、实际 diff |
| Phase 必需真实资源场景 | `test/index/phases/P09/features/P09-9/f008-phase-integration.json`、`test/index/phases/P09/features/P09-9/f009-phase-integration.json`、`test/index/phases/P09/features/P09-9/f010-phase-faults.json` | F-008/F-009/F-010 的正常、安全、审计、重复命令、超时取消/孤儿、原生续接边界；真实 `CommandProcessPort`、临时 git worktree、SQLite、Core authorization、loopback HostClient、临时 dataRoot | not_run | 受测 SHA、CLI 替身模式、授权摘要、Host/SQLite/文件/进程证据、清理状态；不得用 fake CLI 代替真实 CLI |
| P09-13 真实 CLI/模型 smoke | 无本地登记入口；`f011-handoff.json` 中 `p09_13.entry` 为 null | 真实 Codex CLI 最小冒烟、真实模型调用、原生权限/认证/续接与 Node 22/24/26 macOS 矩阵 | not_run；需明确授权、真实凭据与预算 | 独立授权、真实 CLI 版本、模型/Provider、预算、运行范围、平台矩阵、真实事件/进程/认证证据；不得以本地测试替代 |

Phase 场景资产：`test/helpers/harness-codex/fake-cli.mjs` 是明确标注的协议测试替身，`test/helpers/harness-codex/scenarios.ts` 与 `test/helpers/harness-codex/failure-scenarios.ts` 只提供场景、屏障与证据结构。F-008 的 Phase 索引当前只登记范围，没有可执行文件；不得把空 `tests` 数组当作已交付入口。

Node/macOS 矩阵来自 `package.json` 的 `engines.node`（`^22.19.0 || ^24.14.1 || ^26.7.0`）与 `os`（`darwin`）：

| 版本/平台 | Task 局部 | Feature 并集 | Phase 真实矩阵 |
| --- | --- | --- | --- |
| Node 22.19.0 | executed（仅 t011） | not_run | not_run |
| Node 24.14.1 | not_run | not_run | not_run |
| Node 26.7.0 | not_run | not_run | not_run |
| macOS（darwin） | executed（仅文档/索引检查） | not_run | 真实进程/跨层 not_run |

未升级本机工具链，未触发 CI；配置存在不等于执行证据。Phase 真实进程/Git/SQLite/Host 集成与 Node 22/24/26 macOS 矩阵无证据时统一记为 not_run。

## 10. 交接受测 SHA、版本、运行范围和证据引用要求

- 受测 SHA：本文基线为 `fde689bc4067edbb6dd942570c39cc21e6847364`；最终受测 SHA 由 Core 提交冻结。任何证据必须同时记录被测 commit SHA；不引用漂移的工作树、未提交文件或文档描述代替运行事实。
- 版本：`runtimeId: codex`、`contractVersion: 2`、`adapterVersion: 1.0.0`、`sdkVersion: 0.155.1`、CLI 兼容版本 `0.155.1`。调用方描述符不做未登记导出承诺。
- 运行范围：本 Task 只执行 Task 局部 t011；Feature 并集、Phase 真实资源、P09-13 真实 CLI/模型 smoke、Node 24/26 与 macOS 真实矩阵均为 not_run。不得由文档维护重跑重量矩阵。
- 证据引用格式：每层至少记录检查键/场景 ID、被测 SHA、命令、exit code、Node 与平台、临时 dataRoot（涉及 Host 时）、CLI 替身模式或真实 CLI 版本、授权摘要、产物/数据库/进程/清理证据引用。证据正文不含凭据、prompt、代码或私有认证路径。
- 文档、索引、导出名称以最终实现为准；`f011-handoff.json` 的 `task_local`、`feature_union`、`phase`、`p09_13` 字段必须能解析到真实文件或明确 null。局部检查只验证引用可解析、文件存在与范围一致。

## 11. Pi 默认路由与后续职责

- Pi 默认路由保持原规则：`createPiWorkRuntimeFactory` 与 Pi 生产装配未被本 Feature 修改；Codex 只通过 `createCodexWorkRuntimeFactory` 显式 opt-in，缺失/重复 runtimeId、版本或能力不匹配时拒绝，不静默切换 Pi。
- P09-11 负责配置选择与可信装配参数；P09-12 负责业务主链路调度与选择；P09-13 负责最终真实 CLI/模型验收、真实认证/权限/续接与 Node/macOS 矩阵。本文只做已有实现和验收资产交接，不实现上述选择逻辑，也不另写 Phase 共享计划。
- fake CLI、内存替身与文档通过不能清除生产安全或认证阻塞，不能作为真实 CLI/模型或阶段签署证据。

## 12. 阻塞与待验证项

以下均为阻塞/待验证项，当前状态 not_run 或 unverified，不能以 fake CLI 通过清除：

1. 真实 Codex CLI 认证来源、可用性与刷新行为未验证；无真实凭据使用授权。
2. native sandbox、命令拦截、hook 实际加载与进程树停止未验证；`trusted_project` 不是强 OS 沙箱。
3. 原生 JSONL 事件类型、工具关联、usage 与终态协议仅有合成样本，未验证。
4. 原生对话续接的档案格式、稳定事件身份、单写入者与新增 usage 基线未验证；checkpoint 恢复明确 unsupported。
5. Phase 的真实进程/Git/SQLite/Host 组合、清理与审计证据未运行。
6. Node 22/24/26 与 macOS 真实矩阵未运行；仅 Node 22.19.0 的 Task 局部检查有执行记录。
7. P09-11 配置选择、P09-12 业务主链路、P09-13 最终真实 CLI 验收均未交付到本交接范围。

## 13. 本次交付与局部验证范围

本次只新增/更新交接文档、四层交接索引、Task 索引并集和局部守护测试；不新增生产源码、迁移、锁、预算/结算、Recorder、Host 启动或模型路由。导航入口登记于 `docs/acceptance/phase-test-scope.md`。

Task 局部验证只检查本文档和索引引用可解析、文件存在及范围一致性；不重跑 t001～t010 的历史结果，不执行 Feature 并集、Phase 真实矩阵或 P09-13。文档通过、索引存在和局部检查成功都不表示真实模型、真实进程、Phase 集成、Feature 门禁或 Task/Feature 验收成立。

补充类型核对：本 Task 另以仅含 t011 及其 Host 导入图的临时 tsconfig 执行局部 `tsc`，exit 1。3 条诊断全部位于既有 `packages/host/src/runtime/codex-work-runtime.ts` 的 `CodexTrustedRegistration.workspace` 与 `preparation` 类型收窄（TS2339/TS2322）；t011 与本次新增文档/索引无诊断。该生产文件属于 F-008 已完成实现，不在本 Task 修改范围；本文记录为 Feature 门禁前的待处理缺口，不声称 typecheck 通过。
