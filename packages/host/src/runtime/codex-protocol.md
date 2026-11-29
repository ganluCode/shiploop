# Codex 非交互协议调查（F-001）

本机只读帮助检查：`codex --version` 为 `codex-cli 0.155.1`；另检查 `codex exec --help` 和 `codex exec resume --help`。这不是模型调用，也不是生产能力实测。预检只允许精确版本 `0.155.1`；缺失版本、其他补丁版本及未来版本均拒绝，直至独立核对后明确扩展策略。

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
