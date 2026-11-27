# 停止处置审计事件阻塞通知补扫

## 现象与原因

2026-11-16 核对生产数据：local-results 通知扫描停在 1480，1481 是合法内部审计事件 execution.stop.manual，后续 P02 Planner 事件没有生成 delivery。飞书发送器未取得这些通知任务。

该事件由正式停止人工处置入口写入，不在公开 STATE_EVENT_TYPE_SPECS 中，也遗漏于通知已知内部事件列表。通知映射将其当作未知持久类型，短事务回滚，水位无法推进。临时 Codex 监听器只读数据库并通过 codex queue 发送消息，不写入该事件或通知水位。

## 修复

在通知内部事件注册表中复用 EXECUTION_STOP_MANUAL_OPERATION 常量。停止审计保持内部、非订阅，仅正常推进水位，不复制 actorId、evidenceRef 或审计正文到通知。真正未知类型和损坏的订阅事件仍显式拒绝；不吞掉任意异常，不手动跳水位。

## 验证与部署

- 真实临时 SQLite 回归覆盖五种人工处置动作，先复现五项失败，再验证跨批次补扫、后续 Run delivery 和重复扫描不重发。
- 通知投影文件 20 项通过；通知写模型定向契约/SQLite 用例 10 项通过。
- typecheck、build（含已构建入口 smoke）、git diff --check 通过。
- 扩展测试发现两个额外失败：schema 版本预期 79 与实际 80 不一致、删除清点 complete=false。本补丁没有修改迁移、删除清点或其测试；这两项仍待独立处理，不能声称扩展测试全部通过。
- 部署前确认无活动 Attempt，通过正式 host stop/start 更新后台 Host。让现有投影从 1480 补扫，不直接更新生产 SQLite、不重跑 Planner、不自动批准候选。
- 生产回读：扫描水位从 1480 推进到最新 1658，新增 37 条通知任务。首次发送 34 条成功、3 条 channel_failed；原退避重试随后将 P02-F01/F04/F10 的三条 Planner Task 结果补发成功，37 条全部 delivered。
