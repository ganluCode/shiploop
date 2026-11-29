# P09-10 T001 Claude CLI 协议与准备契约

本任务只建立可信静态描述、注入探测协商和错误分类；未注册新的生产 Runtime，未启动模型、安装、登录、修改全局配置或重启正式 Host。

## 可核对依据及版本

本机 `/usr/local/bin/claude --version`、`--help` 以最小环境执行，退出码均为 0，版本为 **2.1.119**。仅执行这两个无模型命令。已安装的 Anthropic 分发文件中还可核对到 PreToolUse 请求/响应及 result 记录的字段 Schema。摘要、二进制 SHA256、观测字段和探测输出 SHA256 保存于 `test/fixtures/claude-cli/2.1.119-observed-metadata.json`，不复制供应商实现、完整 help、凭据或用户配置。

首个 profile 采用精确版本政策 `=2.1.119`；不是支持整个 2.x 的声明。CLI 版本与本 Adapter 版本 `0.1.0`、P09-7 的 `HARNESS_VERSION_MAPPING` 独立核对。未知、预发布、较旧或较新版本均拒绝，扩展范围前须增加真实资料/无模型协议证据及回归。官方站点正文在本次环境返回 403；之前提及但未核实的 v2.1.295/onFailure 条件未进入实现。

help 可核对到非交互 `--print`、stdin `--input-format stream-json`、stdout `--output-format stream-json` 以及显式 settings、setting-sources、MCP 和 permission-mode 选项。初始正文由后续协议连接在首次 send 投递，不拼接到 argv。本模块不构造启动命令，不假设 `--setting-sources` 自身能隔离全部资源。实际配置隔离须由注入探测及 P09-8 复核确认。

PreToolUse 请求字段包含 hook_event_name、tool_name、tool_input、tool_use_id；响应位于 hookSpecificOutput，包含 hookEventName、permissionDecision 和 permissionDecisionReason。已安装版本枚举含 allow/deny/ask/defer；本 profile 仅声明前三项窄映射，defer 的处理须失败关闭，不能作为允许。字段存在不代表钩子已受信加载，更不证明未知工具或失败钩子能阻止副作用。help 明确 bare 会跳过 hooks，因此该模式被拒绝。

stdout 中存在 result/success/is_error 等字段依据，但本模块没有结果解码器。观察到 result 或进程退出不代表 Core Task 通过，也不替代独立停止证据。

## 与现有实现的衔接

`createClaudeHarnessWorkRuntimeFactory` 显式委托 `createSecureHarnessWorkRuntimeFactory`，其接口来自已交付的 P09-8。prepare 先核对元数据，再由原工厂执行获准输入解析、固定工作区、环境策略与身份核验；start 重新核对元数据，并委托原句柄创建。首次 send、唯一 result、usage、cancel 和独立 stopped 继续由原 Harness/P09-7 控制器负责，未复制身份、Schema、权限判断或停止协议。

可信调用者提供实际原生协议 connect/verify 等注册内容，且必须为 claude 类型。元数据探测不得调用模型或进行登录，只接收可信 executable/profile 标识；不取得 prompt、owner token、Core 数据库或凭据。真正 executable 身份、钩子装载和配置绑定仍由 P09-8 已有接口复核，探测声明不能替代该过程。

纯协商要求：CLI 存在、精确版本、全部必需选项、print/流式格式、显式 settings 隔离、default permission mode、禁止 bare，以及可信 blocking PreToolUse、错误失败关闭、配置已核对和明确终态能力。缺失或 unverified 全部拒绝。局部注入成功仅表示测试声明满足协议条件，不代表本机原生 CLI 已验收。

conversationResume、usage 保持 unverified，executionRecovery 为 unsupported；初始调用工具拦截只有注入事实全部满足才 supported。恢复依然须经过 Core 授权、来源证据和预算核对；不支持的恢复不能静默改为新调用。真实权限、恢复、用量、钩子进程及 Node22/24/26 矩阵均列入 P09-13，当前 **not_run**。

## 稳定错误表

| 受控事实 code | RuntimeError kind | reason |
|---|---|---|
| authentication_required | authentication | claude_authentication_required |
| cli_missing / spawnCode=ENOENT | missing_runtime | claude_cli_missing |
| permission_denied | permission | claude_permission_denied |
| configuration_invalid | configuration | claude_configuration_invalid |
| version_incompatible | configuration | claude_cli_version_incompatible |
| protocol_invalid | protocol | claude_protocol_invalid |
| process_failed | process | claude_process_failed |
| timeout | timeout | claude_timeout |
| 未分类非零退出 | process | claude_process_unknown_exit |
| 其他未分类错误 | process | claude_process_unknown |

只使用受控 code/明确 spawn 事实，不从 stderr、异常文本或一般 exit=1 猜测认证、权限或完成。错误不附带原始 cause、供应商正文或秘密。

局部测试入口 `test/modules/p09/f10/t001.test.ts`。P09-7/P09-8 和现有 Runtime registry/capability 回归保留；完整原生 CLI、钩子/模型/恢复验收没有执行，不以替身通过代替 P09-13。

## 本次离线验证

T001 局部 23 项及 scoped-check 收集通过；Core/Host 和新增测试定向类型、生产依赖边界通过。扩大 P09-7/P09-8 与参考 Runtime 回归共 382 项通过、7 项失败；未修改 HEAD 的临时归档副本重跑两份失败测试后完全同名复现：P09-7 T012 一处旧 fixture SHA 不一致，以及 p04-1-pi-composition 的六项已有失败（旧错误原因断言、旧启动时序、缺本地原生锁构建等）。未把扩大回归报告为全绿，未改旧预算、权限或这些历史断言以求通过。

本工作树原无 node_modules；仅复用已有源码根依赖链接进行本地验证，没有安装依赖或重装 Host。gitignore 的 node_modules 规则同步覆盖目录链接，防止提交机器路径。
