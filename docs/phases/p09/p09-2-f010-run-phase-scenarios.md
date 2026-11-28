# P09-2 F-010：Run 链路与业务事实 Phase 场景

交付内容是六组可执行的集成资产、事实对照断言、证据采集与离线重核。Task 本地只执行配置、断言和缺失证据拒绝检查；真实场景留给独立 Phase 必需验证。资产存在和局部测试通过不代表 Phase 场景已经通过，也不代表负责人已签署。

## 场景范围

每组依次执行 debug 关闭、开启两种变体；每个变体独占临时 Git 仓库、SQLite、数据根、Host 子进程、本地 bare remote 和证据目录。项目登记、Profile 确认、计划导入/批准、输入绑定、执行预览和启动均经过真实产品 CLI；Runtime 为受信注入的确定性 FakeRuntime，无模型请求。结果通知只用 `local-results` 受控渠道，保存实际 send 回执，不访问外部消息服务。

| 场景 | 实际触发 | 必需对照 |
| --- | --- | --- |
| `push-enabled` | 获准的 `run-chain-a → run-chain-b`，每 Task 写独立文件，auto_push 开启 | 两次真实检查与 Task commit、Feature 收尾、本地通知；HEAD、Git 历史、bare remote ref、push 持久回执与节点一致 |
| `push-disabled` | 同一 DAG，auto_push 关闭 | 本地提交与收尾仍完成，远端无该分支、无成功 push 节点及 push 记录 |
| `no-change` | 执行前把预期文件提交为基线，两 Task 只重复相同写入 | Task commit 操作为 `no_change`，HEAD 不增加提交；独立核对远端引用与实际 push 结果 |
| `preflight-rejected` | 本地必需 readiness 标记缺失，真实预检拒绝预览 | 无 Run/Attempt/Session、无 Git 或通知结果；通过确切 project/Feature 的操作日志核对失败节点，不编造 runId |
| `verification-failed` | 真实检查进程确定性非零退出，单 Attempt 预算 | 检查批次和节点为失败，后继无 Attempt，无 Git/Feature 收尾成功节点；失败通知只能由真实投递回执证明 |
| `manual-gate` | 首 Task Runtime 已进入后通过 CLI `task block` 添加阻塞，再放行脚本 | 检查通过但审批等待，Run 原因 `approval` 且暂停，节点 `waiting_manual`；后继无 Attempt、无 Git/收尾成功；不解除人工阻塞 |

每个已创建 Run 通过真实 loopback HostClient 和 CLI `debug logs --run` 读取全部观测分页，核对节点、摘要分支状态及依赖，并比较查询前后的 SQLite/Git 事实。正常级别节点必须在 debug 关闭时继续可读；关闭变体不能产生 debug records。跨来源不推定全局序号顺序，只核对有业务因果依据的依赖交付与认领时序。

prompt 哨兵进入真实输入制品，代码哨兵进入工作树，模型输出哨兵进入脚本消息，凭据哨兵进入日志安全投影探针。CLI 输出、HostClient 响应和落盘日志均拒绝这些正文；保存的证据只包含身份、状态、摘要和回执。脚本 Runtime 的用量是合成值，不能据此证明模型计费或生产执行能力。

## 执行索引与前置条件

- Task：`test/index/phases/P09/features/P09-2/tasks/F-010.json`，只包含局部契约检查及登记的受影响夹具回归；Harness selection 仅引用此索引。
- Phase 必需：`test/index/phases/P09/features/P09-2/f010-phase-integration.json`，六个独立入口、十二个 debug 变体。保留 F-002/F-005/F-006/F-007 既有 Phase 索引，不能以 F-010 取代其故障矩阵。
- 场景主入口：`test/helpers/p09-2/run-phase-scenarios.ts`；复用并扩展 `p09-1/logging-fixture.ts` / `logging-host-child.ts`，未传 runScenario 时保持原 P09-1 单 Task 策略。
- 需要干净受测提交、macOS、固定 Node 22.19.0 与已安装锁定依赖。真实 Host 需事先生成当前工作树本地忽略的 `packages/host/dist/native/writer-lock.node`（`node scripts/build-host-lock.ts`）。缺失时应失败，不能降级为替身 Host。

Phase 由负责人独立发起，按索引逐文件串行执行，例如 `node scripts/run-tests.ts test/modules/diagnostics/p09-2-run-push-enabled-phase.test.ts`。每文件有界执行两种变体，不在 Runtime Task/Feature 阶段自动运行。不得通过无文件参数的测试命令扩大为全仓，也不递归调用阶段入口。

## 证据与拒绝语义

每次入口使用新的持久证据目录（默认临时目录；可设置已存在的 `P09_EVIDENCE_DIR` 父目录）。每种变体保存：

- `sqlite.json`：Run/Task/Attempt/Session、检查批次、Git 操作、通知和收尾持久快照。
- `git.json`：实际 HEAD、工作树状态、Git 历史、本地 bare remote ref 与执行前基线。
- `host.json`：HostClient 分页、节点、实际 Runtime 停止和本地渠道调用证据、受管日志及交叉核对事实。
- `cli.json`：独立 CLI 查询分页。
- `evidence.json` / `cleanup.json`：复用夹具的进程树、退出事件、清理核验与故障现场。
- `scenario-result.json`：四类制品哈希、受测 commit、场景和 debug 身份、结果和清理确认。组级 `result.json` 保留所有未执行变体的 `not_run`，固定 `phaseAccepted=false`。

`assessRunScenario` 校验路径、大小、内容哈希、身份、隐私与清理；`assessStoredRunScenario` 进一步绑定四类采集结果并重做业务事实断言，不能靠复制说明或重算哈希制造通过。缺失/矛盾证据为 `inconclusive`，失败/超时为 `fail`，缺报告及未运行保持 `not_run`。资源仅在进程退出确认后删除；不确认时保留现场并失败。

本次交付的十二个真实变体均为 **not_run**。Task 局部日志和工程检查记录在 Harness `verifications/F-010/runtime-logs/`；后续 Phase 必须在新的干净受测 SHA 上收集证据，不复用本地合成断言作为业务事实证明。
