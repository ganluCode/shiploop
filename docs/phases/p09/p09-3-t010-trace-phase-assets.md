# P09 F03 T010 Trace Phase 集成资产

本 Task 交付配置、可运行场景与证据拒绝规则。所有完整场景当前为 **not_run**；局部契约测试通过不代表 Phase 通过，不代表真实模型或飞书验证。本次不部署、不重启正式 Host。

## 实际入口

- Task 局部：`test/modules/p09/f03/t010.test.ts`；索引 `test/index/phases/P09/features/P09-3/tasks/F-010.json`。
- Phase 必需索引：`test/index/phases/P09/features/P09-3/f010-phase-integration.json`，六个已创建的 `test/modules/diagnostics/p09-3-trace-*-phase.test.ts`。
- 运行器 `test/helpers/p09-3/run-trace-scenarios.ts` 复用 P09-2 `runRunScenario` 与 P09-1 真实 Host/CLI 夹具；不复制一套历史业务矩阵，不写 Harness 共享 Phase 状态。

| 场景 | 业务断言 | Debug 关闭/开启 | Node22/24/26 |
|---|---|---|---|
| push-enabled | 两 Task DAG、真实验证、commit、bare remote ref、closeout、本地通知 | not_run / not_run | not_run |
| push-disabled | 两 Task 成功、无远端 push | not_run / not_run | not_run |
| no-change | 无新增代码差异，HEAD 与实际 remote 一致 | not_run / not_run | not_run |
| preflight-rejected | 无获准 Run，无下游成功 | not_run / not_run | not_run |
| verification-failed | 验证失败消耗保留，后继不释放，无 commit/push/closeout 成功 | not_run / not_run | not_run |
| manual-gate | 正式审批等待，后继不释放，不冒充完成 | not_run / not_run | not_run |

## 执行与隔离

在干净且已提交的目标源码中，显式运行索引中的 Phase 测试，例如：

```sh
P09_EVIDENCE_DIR=/private/tmp node node_modules/vitest/vitest.mjs run test/modules/diagnostics/p09-3-trace-push-disabled-phase.test.ts
```

各场景使用自己的临时 Git/SQLite/dataRoot、真实 Host 子进程和 CLI、受控 Runtime 与验证进程。本地 loopback Collector 绑定 `127.0.0.1:0`，仅接收实际 OTLP/HTTP JSON，容量和请求数有界；不使用 mock exporter，不调用外部 Collector。运行器先停止并确认本测试 Host 及其拥有的进程，再关闭本次 Collector 连接和监听器。未确认停止时沿用共享夹具保留现场规则，不清理未知进程或生产资源。

HostStartOptions 仅增加可信代码的可选 runTraceSink 透传到原 Core observer，不从 CLI/环境/业务请求接受 sink 或 Collector。测试子进程显式装配实例 SDK 与已有 sink，退出时在 Host 关闭后执行 SDK shutdown，保存受控 SDK 状态。日志关联使用真实 Attempt Span context，明确是夹具中的可信关联；不声称所有生产日志已经自动关联。

## 证据与拒绝

每个 debug 变体保留共享业务证据（SQLite、Git、Host、CLI、真实停止/退出/删除证明）、实际 OTLP 请求字节、SDK/结构化日志与摘要。新捕获和摘要都绑定源码 commit、实际平台、Node、场景、debug 和 runId，并校验 SHA256；局部合成样本只测试判定器，不作为真实证据。

`assessTraceEvidence` 先重放共享业务事实判定，再核对 Span 唯一性、Run 根和阶段父子、Session/Attempt 身份、验证批次、实际 Git 操作/remote ref、本地通知 receipt、日志 OTel ID 与 SDK 关闭。已知脚本用量每 Attempt input=11/output=3，事件和最终值只计一次；Run 与 Session/Attempt 为重叠视图，失败消耗仍保留。prompt/output/code/credential 哨兵扫描覆盖真实载荷、日志与保存摘要；授权头只发给本地测试端，不保存头值。

缺文件、篡改 hash、错 commit/平台/Node/场景、空捕获、身份错配、缺进程停止/退出、SDK 失败/丢弃或未确认关闭均不能 complete。初始 not_run、执行失败 fail、证据不足 inconclusive 均不冒充 Phase 完成；结果始终 phaseAccepted=false，由 Phase 验收单独汇总。Node24/26、完整正常链路和故障矩阵均待 Phase 实跑。
