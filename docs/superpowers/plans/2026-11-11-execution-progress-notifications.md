# Execution Progress And Start Notifications

用户已确认：只记录流程节点、活动摘要和心跳，不重复写模型回复或工具输出；补齐真实启动飞书卡片。

默认单 Agent。采用 writing-plans / test-driven-development。保留现有修改和活动 Run，不调用模型，不中断执行，不自动提交。

- [x] 增加受控流程日志：消费已提交事件，仅按 Batch 追加到数据根 logs/batches，每行保留 runId 供筛选；两秒轮询、30 秒心跳，每份 4 MiB、两个轮转副本；不读会话正文。记录身份编码、节点、计数、最近活动时间，资源占用不能冒充进程存活。旧 Run 日志保留但不再写入，兼容旧扫描游标。
- [x] 复用 work.session.updated 的 started 持久事实和现有通知 outbox，每 Attempt 一张开始卡片；本 Run 首次 Session 启动同时标明 Feature 开始。排队不发、重放不重复建通知。支持 run_started / task_started 开关。
- [x] 接通 Core / Host 生命周期、配置校验、双语模板和 Skills；提供 tail 命令。
- [x] 定向回归、类型、边界与构建；只读确认活动现场，Host 忙时不重启。

日志是辅助观察，不替代 SQLite 状态、会话证据和验收结论。断电后允许重放末批节点（带 sequence），不以日志控制业务。文件失败不能回滚执行。详细 Token 统计修复独立于本次范围。

## 完成证据（2026-11-12）

- 9 个相关测试文件共 49 项局部回归通过，涵盖日志节点/心跳/轮转/路径拒绝、真实 Session 存储到通知 outbox、幂等扫描和公开通知查询；未调用真实模型或发送测试飞书消息。
- 类型检查、642 个生产文件的边界检查及最终构建/构建产物冒烟通过。未跑全量测试。
- 尝试旧 p07-4-f010-vertical-loop 用例时，在开始 Runtime 前被既有夹具缺少显式 Task 检查政策阻塞（task_check_policy_missing）；该用例没有算通过，也未降低生产门禁。新增窄纵向回归使用正式 Session/通知存储入口覆盖本轮接线。
- 用户明确选择“现在重启，不恢复执行”后，经正式 host.stop/start 更新，Host 实例 `9a56528a-c430-4aea-b4de-6efe61cceb3e` ready。
- F02 原 Run `3662c6a7-bea8-424e-b67c-fc5a426cf7e2` 保持 paused/infrastructure_error，2/7 Task passed；counters 为 runsCreated=1、attemptsCreated=4、runtimeStarts=3、noProgressRuns=0。没有调用 resume 或修改业务数据。
- 真实日志文件已生成，首行记录当前暂停原因。新启动卡片在下一次 Session 真正启动时触发，不补发已消费的历史启动事件。未提交或推送源码。
