# F-011 生产装配边界

`start-entry.ts` 统一调用 `productionHarnessOptions`。没有可信原生安装时保留旧 Pi 装配；绝不从项目配置或用户全局 CLI 设置推断 Codex/Claude 可运行。可信 Host 组合根可用 `HostStartEntryOverrides.harnessInstallation` 提供真实 Codex/Claude 工厂所需的认证、安全、工作区、进程与 readiness 端口；该对象只接受代码依赖，不接受 argv/env 或模块路径。

安装后的三种 Runtime 统一经过 `createProductionHarnessFactory`：复用现有注册表、F-005 启动校验及 F-006 credential 门禁，prepare/start 均重核，保留旧 Pi v1 首次 send 才启动的桥。输入只取 Core Attempt 绑定的 `executionConfiguration`；不回退到可变 effectiveSettings。Native `forRequest` 收到脱离原对象的冻结启动设置；retry/fallback 只由 Core 执行，不进入单次启动参数。缩小的 timeout 进入实际请求 limits，权限、身份与资源核验继续由已有原生工厂执行。配置漂移、认证撤销、未安装路由和未知停止均拒绝或保留现场。

本工作树的 `t011.test.ts` 包含记录端口装配测试和独立临时 Git/worktree 的真实无模型 Node CLI 测试（cwd、argv、过滤环境、超时、取消与停止确认）。它们不是 Codex/Claude 原生能力证明。`verifyNative`/`native.verify`、版本探测和授权认证源仍须由安装者真实提供；没有把 `unverified`/`not_run` 改成 `supported`，没有读取用户全局认证或启动真实供应商模型。

2026-11-30 修复时运行的历史 Phase 套件还存在与此装配无关的结算制品旧字段和恢复 Session wire 断言失败；不能把定向测试通过写成全仓或全 Phase 通过。正式 Run 应继续独立核验本 Task，不据此报告整个 Feature 已交付。

## 当前 CLI 兼容目标（2026-12-01）

Codex 默认目标 `0.172.0`；Claude Code 默认目标 `2.1.333`。分别核对发布方 release 与 npm latest 元数据，再将原生归档下载至临时隔离目录、验证 SHA-256/SHA-512 后执行真实 `--version`/`--help`。Claude 当前归档 npm integrity：`sha512-sMGTBVBBJXhUzyKtuIH5kOoUafns3PgJN8vZ++JEWqd9IGX4RnfD3yKocUMrS4un/YjeXikIZzfr5t2JruAl+Q==`。

Claude 所需 print、stream-json、settings/setting-sources、strict-mcp-config、permission-mode 与 model 参数仍存在；保留旧版 `2.1.119` 兼容。preToolUse 拦截、阻塞/报错拒绝、配置隔离仍须逐调用验证，不因 CLI 版本匹配升级能力。版本适配与默认生产装配是两个独立交付点；本次版本更新不代表缺失的默认装配已完成。
