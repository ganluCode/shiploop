# P09-7 F-010：正常执行与观测脱敏 Phase 场景

固定来源：受管 `phases/p09/designs/f07-migration.md` 的 F-010；requirements SHA-256
`c842523fd3ed52316a1a0f822c1843f72a38556097a7a1d574f8c27ed8157216`。
本文件登记 F-010 的场景资产和影响范围，不修改受管文档或 Phase 共享门禁。

## 分层入口

Task 局部入口是 `test/modules/p09/f07/t010.test.ts`，只加载纯数据辅助器，检查四类场景的装配字段、证据边界、结果/用量引用和 `not_run` 语义。它不打开 SQLite、Git、Host、HostClient 或进程。

Phase 必需入口分别是：

> 当前基线不存在上述四个文件；`f010-phase-integration.json` 只登记目标路径，Phase 不得把未交付文件当作可运行入口或通过证据。该缺口同时记录在 F-012 的迁移/验收文档与证据索引。

- `test/phase/p09/harness-normal-execution.test.ts`：经公开 Core/Host 授权链、临时 `dataRoot`、真实 SQLite、loopback HostClient、Fake 或脚本化 Runner，核对 Session/Attempt、状态事件、制品哈希、水位、启动预算、Git 和获准 fixture 文件。
- `test/phase/p09/harness-result-usage.test.ts`：通过 Host Session/报告读取结果引用和用量，复核 artifact hash/size、作用域、事件水位和重复结算拒绝。
- `test/phase/p09/harness-sensitive-observation.test.ts`：把秘密标记放入 prompt、env、模型正文、工具输出和错误，核对只有获准正文制品含原文；普通日志和节点事件只含摘要或引用。
- `test/phase/p09/harness-recorder-failure.test.ts`：分别注入普通日志写入失败和 required Recorder 失败，核对业务事实保留、后继阻断、事件/用量幂等和结果引用。

四个 Phase 入口当前均为 `not_run`。Task 通过不表示真实 Git/SQLite/Host/进程组合已通过，也不表示 Runtime completed 后 Core 验证、Task 或 Feature 已通过。

## 受信场景索引与影响

| 场景 | 参与组件 | 必须记录的事实 | 状态 |
| --- | --- | --- | --- |
| `normal-execution` | Core authorization、Harness Adapter、ExecutionService、Recorder、SQLite、Git、HostClient、scripted Runner | Session/Attempt 身份、状态事件、结果制品 SHA-256、recording watermark、runtime start budget、Core verification pending、HEAD/refs/index/worktree、fixture diff | `not_run` |
| `result-usage` | Core settlement、Session query、Artifact verifier、SQLite、HostClient | 结果引用 hash/size 和 attempt scope；usage accounting；事件水位；重复 event/usage 拒绝 | `not_run` |
| `sensitive-observation` | Runtime、Recorder、structured log、node event、Host report | prompt/env/model/tool/error 原文只在授权正文制品；普通日志安全摘要；节点事件安全引用；日志文件无秘密 | `not_run` |
| `recorder-failure` | Recorder、ExecutionService、SQLite、HostClient、日志 sink | 普通日志失败不改业务事实；required Recorder 失败阻断后继；重复事件/用量不重算；结果引用可验证 | `not_run` |

Phase 执行必须使用隔离临时仓库和真实 SQLite，Host 使用临时 `dataRoot`，关闭前保留数据库事实、Host 查询、制品 hash、测试 SHA 和清理证据。真实执行未发生时不得生成 `passed` 或伪造证据。

## 保留的适用回归

本 Task 没有修改生产预算、结算、Recorder、日志、Git、迁移或 Host 算法。Phase/Feature 选择时继续保留：

- `test/modules/runtime/p03-6-vertical-integration.test.ts`：真实 Core/Host/Fake、SQLite、Git、文件副作用、Session/Attempt 和 Runtime completed 后的 Core 验证边界。
- `test/modules/runtime/p04-5-recording-host-query.test.ts`：Host 记录查询、正文制品 hash/size、作用域、授权和脱敏。
- `test/modules/runtime/p04-8-recovery-recording-fault-matrix.test.ts`：记录失败、重复事件/用量、迟到结果和业务事实保留。
- `test/modules/runtime/p03-10-runtime-output-negatives.test.ts`：敏感诊断和普通观测输出的拒泄漏边界。

这些真实/历史回归不在本 Task 的正式局部检查中执行；由 Core 按 Feature/Phase 范围选择。Node 22/24/26 与 macOS 真实组合仍为 `not_run`。
