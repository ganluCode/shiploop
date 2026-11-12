# Feature 启动五项修复实施计划

采用 writing-plans / executing-plans，默认单 Agent，执行用户已批准的五项修复。

目标：修正 Run 归属、提供完整离线预检、隔离 Feature 检查政策身份、统一资源预算语义、改进阻塞诊断与编码任务统计。保留已有 dirty worktree、历史审批和执行证据，不启动真实模型，不直接修改生产 SQLite。

规格：`docs/testing/2026-11-11-feature-start-gates-audit.md`。

- [x] 1. 添加 Batch 锚点不同于 Run Feature 的恢复回归；修正 application / SQLite 现场与事务的身份使用。
- [x] 2. 为生产 preview / resume 共用离线准入检查，汇总 Profile、检查、Runtime/模型/认证存在性、工具、文档和交付配置，接通 Host/CLI 结果校验。
- [x] 3. 按 Feature 的 Task 检查、Feature 检查及共享规则计算 scoped digest；既有 whole-policy 摘要保持可验证兼容，不重写历史批准。覆盖批准、预览、启动、恢复、Task 和 Feature 验收。
- [x] 4. Task DAG 比较已知资源 usage，未知 usage 明确诊断；恢复判断与认领保持一致，不重置或虚构计数。生产尚无完整 Token/费用用量账本，配置此类总上限而用量未知时明确拒绝，不伪报耗尽。
- [x] 5. 统一保留具体阻塞原因与诊断，编码交付统计排除历史规划 Task；补齐 HostClient/CLI 回归。
- [x] 6. 运行受影响局部测试、类型检查、边界与构建；只在确认 Host 空闲后正常更新重启，正式只读复核 F02。

验证重点：CAS 与幂等重放；活动/未知进程不能释放；不相关 Feature 检查变化不使 scoped 审批失效；相关变化仍拒绝；旧审批不自动升级为新授权；预算未知与真实耗尽区分；preflight 不执行命令、Git 写入或真实推理。

## 完成证据（2026-11-11）

- 五项修复的相关回归：16 文件、193 项通过；类型检查、边界检查和构建通过，未跑全量测试。
- 升级时现场制品数 27,057 超过默认备份文件上限。升级备份创建与校验现共用按制品数推导的有限文件上限，保留字节/单文件/完整性保护；升级及备份额外 18 项测试通过，最终构建通过。
- 正式 Host 启动成功，实例 `f7a7705d-bef3-4290-a0ec-076027d9d10d`，SQLite v78 迁移通过启动路径完成。
- 正式 HostClient 复核 F02：审批 `valid=true`，编码任务总数 7；原 Run `3662c6a7-bea8-424e-b67c-fc5a426cf7e2` 保持 paused，恢复入口 `executable=true`、`blockedBy=[]`，RuntimeStarts=0。
- 未调用 resume、未启动模型、未直接 SQL 修生产数据，未提交或推送。恢复预检通过不代表真实执行/交付已验证完成。
