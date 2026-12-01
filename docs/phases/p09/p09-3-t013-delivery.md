# P09-3 F-013 OTel 分层测试索引、兼容矩阵及交付说明

本说明登记当前最终 diff 可核对的测试入口和 OTel 交付边界。它不把资产存在、局部测试通过或模型声明当作 Feature/Phase 通过；真实 Host、SQLite、Git、进程和 OTLP 场景仍由 Phase 负责人执行。

## 需求和回归覆盖

PRD 需求映射如下：

- **FR-1 链路和身份**：F-001、F-003、F-004、F-005、F-006、F-007、F-009 的局部测试覆盖 Run→Task/Attempt→Runtime Session→Verification→Git/Closeout→Notification 的父子关系、业务 ID、日志 ID 和失败状态；F-010 的六个真实集成入口覆盖正常、push 关闭、no_change、preflight 拒绝、验证失败和人工门禁。
- **FR-2 开关和故障隔离**：F-002、F-009、F-011 覆盖默认关闭、显式开关、Collector 不可用、exporter 失败、关闭失败、队列/超时和 required Recorder 失败的区别；F-011 的真实故障与关闭组登记为 Phase `not_run`。
- **FR-3 安全和用量**：F-001、F-008、F-009、F-010 覆盖字段白名单、debug UUID 与 OTel `traceId/spanId` 区别、敏感数据扫描、Token 去重、失败消耗和 overlapping 口径。
- **FR-4 恢复、重试和交付**：F-003～F-008、F-012 覆盖重复/乱序/迟到、Runtime fallback、验证重试、Git/通知回执、暂停恢复、并发隔离和资源清理；真实 Host/SQLite/Git/进程代表场景保留在 F-010～F-012 Phase 矩阵。

受影响调用链按日志契约、Core/Host 装配、Runtime、用量、验证、交付、通知和恢复登记。最终 diff 只增加测试、索引和说明，未修改 schema/迁移、锁/派发、Git/worktree 或进程停止基础行为，因此不新增迁移回滚、竞争、基础停止回归；已有 F-011/F-012 Phase 索引保留这些真实检查入口。这里明确记录：schema/迁移、锁/派发、Git/worktree 或进程停止基础行为未修改。

## 分层索引

- Task 局部入口：`test/modules/p09/f03/t013.test.ts`，索引为 `test/index/phases/P09/features/P09-3/tasks/F-013.json`。
- Feature 局部合集：`test/index/phases/P09/features/P09-3/feature.json`，登记 F-001～F-013 的真实 Task 索引。
- F-010～F-012 Phase 候选回归：`test/index/phases/P09/features/P09-3/f013-phase-matrix.json`。F-010 登记六个 P09-3 Trace 场景；F-011、F-012 登记的是可复用 P09-2 基础回归，并非 P09-3 OTel 故障及恢复真实集成资产。当前未发现 F-011 所需真实 Collector 故障、关闭和性能场景，也未发现 F-012 所需真实 OTel 并发、恢复和重试场景；这些资产缺失，不能仅靠索引视为已交付。

每个 Phase 入口都要求临时 dataRoot、独立 SQLite/Git 和受控 loopback Collector；不重装、停止或重启正式 Host，不调用真实付费模型。当前 Phase 状态统一为 `not_run`。

## macOS Node 矩阵和结果记录

矩阵定义覆盖 SDK 加载、开关、导出失败、父子关联、日志 ID、Token 去重、安全扫描和关闭；真实 Host/SQLite/Git/进程代表场景属于 F-010～F-012 Phase 必需矩阵。

| 平台 | Node | npm | 当前范围 | 状态 |
| --- | --- | --- | --- | --- |
| macOS/darwin | 22.19.0 | 10.9.3 | Feature/Phase 定向矩阵 | `not_run` |
| macOS/darwin | 24.14.1 | 10.9.3 | Feature/Phase 定向矩阵 | `not_run` |
| macOS/darwin | 26.7.0 | 10.9.3 | Feature/Phase 定向矩阵 | `not_run` |

可复用结果记录绑定 `commit: 921121d41042d54fe3b5a04dca7af3f3f85600ae`、`package-lock.json sha256: ed8306ef127bd172b4a1f9129fe450a603df8b7c1e79b6413af867a156fcf06c`、平台 `darwin`、精确 Node/npm、测试入口和范围。没有为了矩阵升级本机 Node，也没有调用真实付费模型。

## OTel 配置、边界和回退

生产配置只由可信 Host 装配读取。默认关闭时不注册 exporter、不连接 Collector、不创建导出计时器；显式启用才接受可信 Collector 配置。采样、批量导出、有限队列、导出超时和关闭预算沿 `packages/host/src/runtime/host-telemetry.ts` 的实现与 F-011 预算验证。配置错误、SDK 加载失败、同步抛错、异步拒绝、Collector 不可达、队列满、exporter 失败和 shutdown 失败均降级为有界诊断与 no-op 观测，不改变业务事实提交、验证回执、Git 副作用或通知结果。

导出只使用字段白名单：`projectId`、`phaseId`、`featureId`、`taskId`、`runId`、`attemptId`、`sessionId`、`provider`、`model`、`status`、`errorCode`、`durationMs`、`retryCount` 及受控 Token 汇总。禁止 prompt、模型输出、工具正文、代码、路径、凭据、远端 URL、异常正文和自动资源环境泄露。采样丢弃保留缺口语义，不重试业务补采样。

现有 debug UUID `spanId/parentSpanId` 是兼容字段；OTel traceId/spanId 是非零固定长度身份，二者不互换或截断。暂停/重启后只有可信并核验归属的上下文才可 parent/link；否则输出 `recovery_fragment` / `context_untrusted`，保留业务 `runId`，不声称连续 Trace。用量沿既有规范化和去重口径，Session/Attempt/Run 是 `overlapping` 视图，未知值缺失，不写 0，不把请求 retry 推算成业务 Attempt。

## 依赖核验

截至查询日期 **2026-11-27**，当前 `packages/host/package.json` 和 `package-lock.json` 实际记录：

| 包 | 版本 | 许可证 | 上游来源 |
| --- | --- | --- | --- |
| `@opentelemetry/api` | `1.9.0` | Apache-2.0 | `https://github.com/open-telemetry/opentelemetry-js` |
| `@opentelemetry/exporter-trace-otlp-http` | `0.208.0` | Apache-2.0 | `https://github.com/open-telemetry/opentelemetry-js` |
| `@opentelemetry/otlp-exporter-base` | `0.208.0` | Apache-2.0 | `https://github.com/open-telemetry/opentelemetry-js` |
| `@opentelemetry/otlp-transformer` | `0.208.0` | Apache-2.0 | `https://github.com/open-telemetry/opentelemetry-js` |
| `@opentelemetry/resources` | `2.2.0` | Apache-2.0 | `https://github.com/open-telemetry/opentelemetry-js` |
| `@opentelemetry/sdk-trace-base` | `2.2.0` | Apache-2.0 | `https://github.com/open-telemetry/opentelemetry-js` |

上游来源：https://github.com/open-telemetry/opentelemetry-js。

Star 数：unavailable（本任务未调用网络或 GitHub API）；维护状态：unverified（仅核对锁文件版本、许可证和仓库来源，未作实时上游维护查询）。许可证和版本可得，Star/维护状态字段不可得或未核验，按此记录，不作正面结论。

## 交付状态

- 代码交付：present（本任务交付测试索引、矩阵索引和说明，不改变生产 OTel 实现）。
- 单元通过：pending（本任务最近一次完整检查结果见交付报告；此状态不代表 Feature 门禁）。
- 可信 Feature 门禁：not_run。
- Phase 实测：not_run。
- Node 24/26 定向运行：`not_run`。
