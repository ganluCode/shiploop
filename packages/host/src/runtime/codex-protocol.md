# Codex 非交互协议调查（F-001）

本机只读帮助检查：`codex --version` 为 `codex-cli 0.155.1`；另检查 `codex exec --help` 和 `codex exec resume --help`。这不是模型调用，也不是生产能力实测。这是历史检查记录。2026-12-01 已独立核对官方稳定版 `0.172.0`（发布标签 `rust-v0.172.0`）的摘要、`--version`、`exec --help` 与 `exec resume --help`；当前默认协议版本为 `0.172.0`，同时保留 `0.155.1` 旧安装兼容。未评估的版本仍拒绝；版本通过不替代认证、权限、原生 Hook 与停止能力证据。

## 已核对的帮助参数

`exec` 描述以缺省 prompt 或 `-` 从 stdin 读输入，`--json` 将事件打印为 stdout JSONL，`-C` 设置工作根，`--sandbox` 提供 `read-only`、`workspace-write`、`danger-full-access`，`--ignore-user-config` 不加载用户 config 但认证仍使用 CODEX_HOME。`resume` 帮助支持显式 session ID、`-` 输入、`--json` 和 `--ignore-user-config`；其帮助没有与 exec 相同的 `-C` 或 `--sandbox` 参数表。帮助不证明实际安全隔离、认证可用或续接可安全实施；不得用 `--last` 或绕过 sandbox 参数替代授权。

## 协议证据及能力

当前未获得经核对的本机事件类型定义，也未运行真实模型：已验证的原生事件集合为空。下面是供离线解析测试使用的合成 JSONL 示例，字段及事件名称均为假设，不能作为该 CLI 的协议或实测证据：

```jsonl
{"type":"thread.started","thread_id":"example-session"}
{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":3}}
```

`CODEX_UNVERIFIED_CAPABILITIES` 保守声明初始输入、取消、停止、用量、对话续接为 `unverified`，checkpoint 为 `unsupported`；权限和隔离没有已证实条目。JSONL、认证来源、本机登录/环境认证、配置隔离、sandbox 实际约束、取消与子进程停止、usage 和 resume 的执行行为均待真实独立 smoke/Phase 核验。帮助描述的参数本身不升级成 supported 运行能力。可信装配可注入独立验证的能力事实；预检要求 JSONL、认证和初始输入为 supported，并通过 P09-7 对权限、隔离和恢复的要求检查；否则启动前拒绝。注入测试的 supported 不代表生产实测。

`createCodexPreflight` 是纯准备转换，快照探测事实并冻结校验后的请求，不探测 CLI、不运行进程、模型或工具。它不是完整的 Adapter；实际 `start`、`send`、监督与注册由后续任务交付，不能把该预检视为可运行的生产集成。P09-7 的 prepare 只准备，start 建立句柄，send 才投递首次获准输入。数据 Schema 仍为 v1，Harness 方法契约为 v2。

`commandId` 是 Core 写命令幂等键，`invocationId` 是获准执行键，原生 Session ID 是运行证据；三者不要求相同。相同 commandId 如何复用同一获准执行由 Core 持久回执链保证，不由 Adapter 的本地缓存取代。对话续接不是工具副作用的断点恢复。

稳定诊断：CLI 缺失为 `missing_runtime/codex_cli_missing`；未知版本为 `configuration/codex_version_unknown`；不兼容版本为 `configuration/codex_version_incompatible`；JSONL 或初始输入不足为 `configuration/required_capability_unavailable`；认证不足为 `authentication/codex_authentication_unavailable`；权限、隔离及恢复使用 P09-7 的现有 reason。诊断不包含可执行文件或认证路径。

## F-007 对话续接边界

入口为 `createCodexPreparation` 的可选 `recovery.resolve`，类型从 Host Runtime 入口导出为 `CodexRecoveryOptions` / `CodexRecoveryLease`；`createCodexAdapter` 将其决定和来源水位通过现有 `HarnessHandle.recoveryRecording` 交给 Recorder。Core 的恢复应用服务与来源授权仍是权威：resolver 必须交付 Core 已决定的 resume/new、来源项目/Task/Attempt、经验证的停止事实、工作区权限及绑定新 invocation 的独占写入租约，并在 `assertCurrent` 中重新核验。Adapter 不建立租约、重开旧 Attempt、修改预算或重放不确定工具操作。未知停止与写入风险即使在 auto 下也拒绝。auto 只有收到 Core 明确的 new 决定才走 exec；required 不接受该降级，配置或版本失败不会自行改用新 Session 或模型。

来源档案来自受信格式解析器；必须对不可变来源引用授权，验证摘要、原生 Session 身份、格式/CLI 版本及模型/Provider。档案和当前 CLI 的关联还必须经 `verifyNative` 的 `recoveryBound=true` 确认，防止仅用 Session ID 打开未经批准的本机同名档案。没有来源解析器或原生安全证据时明确拒绝。不会使用 last、最近会话、模型路径或供应商私有数据库，不复制认证材料。

exec 与 resume 向原生验证器分别提供 `operation`、固定 cwd、argv、冻结模型/Provider、权限与认证/配置隔离绑定。resume 不借用 exec 的 -C/sandbox 参数作为证据；验证器必须核对 resume 的有效配置可落实所有约束，否则 `codex_native_not_verified`。

本 Task 的脚本协议用 `event_id` 验证续接新增边界：来源解析器给出历史事件 ID、水位及本次 usage 口径；历史事件不投影、不结算，新增 ID 重复只记录一次，同 ID 不同内容拒绝。没有稳定 ID 的续接输出拒绝，不能把历史成功当当前终态。只有验证为 current_turn 的 usage 才按新增量报告，否则 tokens 为 null、completeness/coverage 为 unknown。公开恢复记录不含档案正文或认证材料，Core 记录水位仍由既有 Recorder 核对。

`CODEX_RECOVERY_CAPABILITIES` 明确 conversationResume/nativeHistory/nativeFork 为 unverified，executionRecovery（checkpoint）及模型切换为 unsupported。本 Task 的 codex-rollout/0.155.1 档案描述及 event_id 是注入解析器与脚本事件的离线契约，尚不是实测 CLI 格式或事件能力。生产续接需要 P09-13 证明格式解析、稳定事件身份、有效 cwd/sandbox/配置/认证和单写入者，缺少这些证据不能启用。局部测试入口为 `test/modules/p09/f09/t007.test.ts`；真实 CLI/模型、Phase Git/SQLite/Host/进程组合与 Node 22/24/26 矩阵仍为 not_run，由原 F-009/F-010 Phase 范围及 P09-13 分别核验。

## 2026-12-01 兼容更新

Codex `0.172.0` 官方 macOS arm64 归档 SHA-256：`bd121f8abd6b28b3fc476da04a348e25a83e89eda19d39107f68f8e966053092`。CLI仅在隔离临时目录执行版本与帮助，没有运行供应商模型或复制认证。新版本 exec/resume 额外传递 `--ignore-rules`，继续使用 `--ignore-user-config`；不传递 bypass approval/sandbox/hook-trust 参数。准备原生 binding 与恢复 recording 使用实际探测版本，避免把新执行错误记录为旧版本。

基础启动与档案恢复分开核验。`codex-rollout/0.155.1` 仅保留既有脚本契约；旧档案不因新CLI获准而自动升级，CLI/archive 版本不匹配继续拒绝。新CLI档案解析和恢复权限仍为 unverified，需要独立真实格式与安全证据；不宣称本次帮助检查证明原生恢复可用。
