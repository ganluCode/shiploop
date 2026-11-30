# F10-T010 Claude Phase 场景

补齐 `test/helpers/harness-claude-f010/scenarios.ts` 与 `t010.test.ts` 的局部场景契约。夹具只定义可核验的真实 Phase 前置条件：临时 dataRoot、Git/worktree、独立 SQLite、loopback Host 和受监督 fake Claude CLI；不启动正式 Host、不写正式数据库、不声称 Phase 已运行。

三个场景分别覆盖正常执行、权限副作用和脱敏边界。正常场景要求 Attempt/Session 身份、受管 prompt/规范、固定 cwd/环境、工具成果、局部测试、Recorder 水位、结果引用及 pending 验证事实。权限场景要求允许工具有受限文件成果，未授权命令、复合命令、push、Core 写入和 worktree 删除均拒绝，并核对 Git/Core/清理事实。脱敏场景要求普通日志、事件摘要和回执只含摘要或引用，正文仅通过获准导出制品携带。

`createClaudeCliManifest` 只接受工作树内的 prompt/规范路径、有限环境名和结构化动作；断言函数只检查证据形态、无副作用和秘密边界。所有 Phase 场景状态固定为 `not_run`，真实 Claude CLI/模型、Node 24/26、跨层 Git/SQLite/Host 验收由后续 Phase 入口执行。

## 可执行资产与实测范围

三个 `test/phase/p09/claude-*.test.ts` 入口调用 `phase-fixture.ts`；`fake-cli.mjs` 实际读取私有 prompt/规范、验证 cwd 和显式环境，经私有 loopback hook 请求驱动现有 `createClaudePreToolUse` 和 Core 命令控制器，仅 allow 时执行真实文件脚本/Node 局部测试。复用 F009 `createClaudeHarnessConnection`、现有监督启动器和真实 Recorder/制品发布器；普通事件正文经过 Recorder 秘密标记过滤。临时 Host 在记录与停止后查询实际 Session/Attempt/水位。finally 关闭临时 Host/客户端/hook server 并确认进程停止；证据根保留。

2026-11-29、macOS、Node 22.19.0：三个入口分别实际通过（3 项），报告均 cleanup confirmed。工作树内仅构建被忽略的 native lock 测试产物，未部署正式 Host。

这是有限范围真实资源接线检查：复用 evidence-fixture 预置的 Fake Core 身份，Host 主要验证查询，尚未覆盖生产 Claude runtime factory 从正式 Core claim 到全部结算的自动链路。拒绝项各用独立 hook 实例隔离，不能据此证明同一原生 CLI 会话的失败停止。报告明确标记这些范围。完整 Phase 验收、原生 Claude/模型和 Node 24/26 矩阵仍为 not_run；不能将这三个入口通过替代完整 Phase 验收。

TypeScript 定向检查覆盖 Core/Host 源码及新增资产；全仓 tsc 仍存在其他历史测试/脚本错误，不宣称全仓类型通过。索引位于 `test/index/phases/P09/features/P09-10/`，局部与 Phase 选择分开。
