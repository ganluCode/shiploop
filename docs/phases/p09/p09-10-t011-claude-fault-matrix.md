# F10-T011 Claude 故障矩阵构造与未完成项

交付状态：`incomplete`。Phase 矩阵：`not_run`。不得据局部检查全绿签署 Phase 或宣告全部 Acceptance 完成。

固定需求输入 `requirements` 已核验：SHA-256 `5cfe92c2d24d354aead7c2a6f0c336074d720827c240b99520cee540cb709ad2`，工具返回 `verified: true`。实现依据受管 `phases/p09/designs/f10-migration.md` 的 F-011；没有修改受管文档、正式 Host、正式数据库、审批或交付元数据。

## 已有资产

- `test/modules/p09/f10/t011.test.ts`：只在本 Task 执行。验证 27 个场景的分组、Node 22/24/26 与 macOS 初始 not_run 矩阵、故障屏障顺序、manifest 边界、持久重放/故障/隔离/恢复断言的正负例，以及局部/Phase 索引分离。
- `test/helpers/harness-claude-f011/protocol.mjs`：I/O 可注入的 synthetic 协议脚本；准备屏障后请求真实钩子，允许后启动工具，等待工具实际运行屏障，再触发故障。拒绝不启动工具，result-first 不等待工具停止。
- 同目录 `cli.mjs`：Phase 使用的真实进程入口，读取受管 prompt/规范并生成摘要启动标记，通过私有 loopback 钩子请求权限，启动同进程组工具。工具写入 ready 与持续写入标记；所有屏障有界等待，Phase 控制方显式放行。非零退出、SIGKILL、截断、钩子响应故障和超时各有独立分支。导入本模块不会启动 CLI。
- 同目录 `phase-fixture.ts`：复用 `p03-6/stopping-fixture.ts` 的真实 Core、SQLite、Recorder、结算和监督装配，在测试策略槽接入生产 Claude connector/hook。用真实 SQLite/启动标记/进程组身份构造重放与隔离断言；捕获清理前的持久状态，finally 通过受信身份独立停止、核验进程组、关闭流/Host/数据库。只保留临时证据，不直接释放租约或删锁。
- 四个 `test/phase/p09/claude-fault-{replay,stop,hooks-security,recovery}.test.ts` 入口可独立选择。Task 未运行任何入口。
- `test/index/phases/P09/features/P09-10/f011-phase-integration.json` 登记 Phase 入口、基础监督/Host 丢失/恢复重探回归与已知缺口；`tasks/F-011.json` 仅登记局部单测。

`phase-fixture.ts` 的 Core 配置沿用前置 fixture 的 `fake` 策略槽，实际协议处理使用生产 Claude connector；这不是正式 Claude factory 从生产调度入口出发的验收证明。每个 Phase case 预算 60 秒，CLI 屏障预算 30 秒，受监督进程预算不超过 12 秒，finally 保留证据根。报告记录 commit、Node、平台、协议、停止身份及资源状态。未修改公共接口或基础监督实现，故不追加完整迁移链。

## 仍未满足的范围

1. 当前生产 `ClaudeStreamMapper.assistantRecord` 不映射原生 usage，`resultRecord` 的 usage 固定为 null。因此故障场景要求保留已经发送的 5/2 Token 的断言会暴露真实缺口；没有在测试装配中补造结果用量。此结论来自源码核对，未运行 Phase 来验证。
2. 当前生产 connector 对带恢复来源的 auto/required 请求稳定拒绝 `claude_recovery_unavailable`。`recovery-phase.ts` 复用既有 `SyntheticRecoveryDriver`、synthetic 记录器/用量账本与 Core 纯能力决定，覆盖坏档案、旧 writer、未知停止、新建与模拟续接边界。这些证明属于 fake adapter 层，不能作为 Core 对真实来源的授权、真实 SQLite 历史去重或 Claude 原生恢复证据。该入口即使 adapter 边界通过，报告仍保持 `status: not_run`，并记录 Core 授权缺口。**Acceptance [5] 的完整跨层恢复证明尚未交付。**
3. workspace-binding/permission 漂移通过可信测试回调注入，租约丢失走真实 Core 到期入口；尚未构造通过完整持久配置变更面触发漂移的场景。迟到代次用现有 startup fencing 拒绝旧事实，但没有建立一个已运行的新 Claude 执行来证明其不被覆盖。Acceptance [4] 仍有这些覆盖缺口。
4. receipt-lost 与 Host restart 分支重放持久 commandId 并查询 Session；尚缺专用公共回执查询的“网络丢回执”注入。真实 Phase 运行和这些额外断言都不能由本次局部结果代替。

以上是任务未完成项，不是通过缩小 Acceptance 得出的完成声明。完整 Core 授权恢复、持久安全变更、迟到事实对新执行的保护、回执查询，以及 Phase 中发现的生产缺陷仍需后续实现/核对。没有将能力决定当成 Core 授权，没有用 Adapter Map 作为重启证明。

## 实际局部验证

- 首轮正式 scoped-check：退出 1，5 个测试因空矩阵及未实现证据断言而失败，是有效 RED。
- 协议脚本测试轮：新增屏障/故障测试因 `fault_protocol_not_implemented` 失败；屏障测试同时观察到超时，不将超时单独当作行为 RED。
- manifest 回归轮：16 个测试中仅 manifest 负例失败，未知故障名/工作区外 root 未被拒绝；补上精确故障名与目录边界校验。
- 最终命令：`/Users/ganlu/.nvm/versions/node/v22.19.0/bin/node packages/core/src/adapters/process/scoped-check.ts p09-f10-t011 test/modules/p09/f10/t011.test.ts`，退出 0，实际收集 16 个测试。报告：`/tmp/shiploop-local-check-Vg17we/result.json`。
- 定向类型检查：临时 tsconfig 继承项目配置，仅列本任务单测、Phase 夹具和四个 Phase 入口，`tsc -p <temporary-config> --pretty false` 退出 0。临时配置已删除。没有运行全仓 typecheck/build/test。
- 未运行：所有真实 CLI/工具进程、Git/SQLite/Host 故障场景及基础回归矩阵，Node 24/26，真实 Claude/付费模型。全部保持 `not_run`。

正式 commit/push、Phase 选择与验收由 Core 管理。本 Task 没有执行这些操作。
