# P09-8 F-008 安全装配与分层检查

本交付位于受测 Feature worktree；没有部署或重启正式 Host。新增 Host 入口 `createSecureHarnessWorkRuntimeFactory` 返回标准 v2 `WorkRuntimeFactory`，由可信 Host 代码显式注入；生产 `productionPiOptions` 与 Pi 默认路由保持原接线。未安装 Codex/Claude 生产路由，也不从项目配置读取模块、可执行文件或权限函数。

## 可信入口与调用顺序

1. Core 注册表核对描述符、能力目录、provider/model、权限和隔离模式。`prepare` 冻结请求，可信 `forRequest` 返回本次 workspace/environment/commands/process/resources/native 配置。
2. 复用 `createProcessBackedHarness` 的 workspace guard、环境引用授权、固定 cwd 与环境不可变快照。缺必需组件、环境认证或身份漂移时拒绝。
3. `start` 构造 Core 命令控制器、required 审计、Host 原生安全投影。可信原生适配器核对实际配置和 hook 加载；能力不足或投影不一致时不调用协议 `connect`。
4. `send` 复用单一监督进程启动器；持久进程身份确认前不释放执行。协议只能通过工具 facade 调用 `executeProcess`：Core 权限→native进一步收窄→再次授权核对→可信工具启动→资源登记核对→审计消费。工具启动必须使用传入的 tool-only 环境并经既有资源服务登记，独立进程组必须出现在当前 snapshot；未登记身份请求取消并阻断。
5. 工具正文经 F-007 的 `publishBody` 进入既有 Work Recording/Artifact 路径；普通事件只含安全元数据和引用。required 发布/消费失败请求停止；业务成功仍由 Core 验证与收尾决定。协议结束或取消后 facade 关闭。
6. 监督进程 `stopped` 触发 Core resource verifier，不以协议 `stopped` 的正向值为前置条件，避免协议等待 Core 时循环。Core 核对所有已登记进程及完整身份；停止未知或输出消费不完整时拒绝协议 `completed` 成功收尾。不清锁、不直接释放租约、不重建恢复状态机。协议连接失败后已启动组也经原监督控制路径请求停止，未知停止保留占用。

`forRequest` 仅由可信 Host 闭包持有 WorkRuntimeContext 中既有服务；不把 owner 客户端、业务数据库连接、Git 服务或环境解析器交给协议。该模式是 trusted-project 约束，不宣称阻止同用户恶意 shell 读取文件。`native.kind` 是投影契约种类；脚本假 Harness 可测试配置消费，但不能据此标注真实 CLI 已验证。

## 检查索引与职责

实际局部文件见 `scripts/acceptance/p09-8-security-scope.ts`，按准备、权限、监督、审计装配分组。F-001～F-008 文件均已存在。F-008 局部测试使用注入进程、协议和资源服务，不启动真实 Git、SQLite、Host 或子进程。它不替代 Feature 当前正式门禁，也不修改 task_union 配置。

受影响历史回归候选保留 Pi composition、composition-root、runner、controls 以及命令工具、MCP审计、Recorder和发布器检查。根据最终 diff 单独选择；不在每个 Task 机械运行整仓 verify 或重复同提交已通过的检查。

F-009 必需集成：真实临时 Git/worktree、SQLite、loopback Host、脚本 Harness 的固定 cwd 成果、环境读取和跨 Session 隔离、命令拒绝无副作用、分块秘密扫描、输出指标及 Artifact hash/查询证据。F-010 必需集成：竞争租约/元数据锁、执行代次与重启恢复、全部组停止核验及未知保留。当前仅登记行为要求；对应真实文件由 F-009/F-010 交付后加入索引，禁止提前引用不存在文件。当前这些 Phase 场景均 `not_run`。

P09-9/P09-10 接入使用显式 v2 registry entry、冻结准备句柄、Core 命令 facade 与资源停止证明；不得获得通用 owner fallback。模型路由仍由正式项目策略和目录决定；本入口不选择模型、批准计划或改变预算。完整生产链整合由 P09-12 负责。

## macOS Node 矩阵与证据边界

package.json 声明范围：`^22.19.0 || ^24.14.1 || ^26.7.0`。

| 范围 | Node 22.19.0 | Node 24.14.1+ | Node 26.7.0+ |
| --- | --- | --- | --- |
| F-008 注入局部与 Core/Host 定向类型检查 | 本次实测，结果见故障回执 | not_run | not_run |
| 真实资源 Phase F009/F010 矩阵 | not_run | not_run | not_run |
| 真实 Codex/Claude CLI native sandbox/hook | not_run | not_run | not_run |
| 全仓历史 verify/生产部署验收 | not_run | not_run | not_run |

扩大 Pi 回归存在失败，需区分 HEAD 基线与本次改动；最终结果写本次回执，不以局部通过宣称整体兼容。根 typecheck 还包含历史测试夹具和未构建入口错误；本次对 Core/Host 生产源码及新增局部测试执行定向类型检查。未运行真实版本或真实原生能力一律保留 not_run。

基线对照实测：未修改 HEAD 临时副本与当前 worktree 的 `p04-1-pi-composition.test.ts` 均为 13 passed / 6 failed，失败名一致：

- `[case:registry-invalid-entries] refuses unknown, duplicate, incompatible and module-path entries before startup`
- `[case:host-pi-complete] Host exposes Attempt, Session, events and fenced Core settlement`
- `[case:host-pi-no-usage] Host exposes Attempt, Session, events and fenced Core settlement`
- `[case:host-pi-cancel] Host exposes Attempt, Session, events and fenced Core settlement`
- `[case:core-pi-start-failed] Core fences late Pi facts and retains unknown-stop occupancy`
- `[case:sdk-absent-core-fake] SDK absence leaves Core, Host, CLI and Fake assembly usable`

`production-pi-runner.test.ts` 两侧均因 `shiploop-core/logging` 构建入口缺失而未收集测试。本次选定的其他回归单独记数；这些既有失败未被改写为通过，待独立修正旧夹具/构建前提。
