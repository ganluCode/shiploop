# P09-12 F-012 正常主链场景交付

Task 局部入口为 `test/modules/p09/f12/t012.test.ts`。导入场景描述或驱动不会分配临时资源；局部只检查装配、受测身份、独立证据引用与失败传播。

独立 Phase 入口：

- `test/phase/p09/harness-planning.test.ts`：三个明确注册的离线替身路由，真实 Core/Git/SQLite 与认证 loopback HostClient，受限提交候选；检查批准前不启动编码，显式批准后的正式计划状态。替身不是原生供应商可用性证据。
- `test/phase/p09/harness-main-chain.test.ts`：复用 P09-2 真实 Host 子进程、两个依赖任务、真实检查进程、bare remote、提交/no_change、通知投递与停止证据。只接受干净受测 SHA；push-enabled/no-change 分别运行独立资源及 debug 开关组。
- `test/phase/p09/harness-configuration.test.ts`：交付 P09-11 登记的 FREEZE-SESSION-A-TASK-B 资产。以脚本实际进入等待屏障为准，核验活动 Session，更新配置后 A 的输入快照/摘要不变，放行后 B 使用新策略；原 Batch 快照不变、每个 Task 只有一个 Attempt，真实检查及提交成功。证据在清理前写到独立临时目录并重读摘要。

证据校验拒绝受测 SHA、Node、Adapter、输入摘要、配置摘要、场景或 Run 不匹配，也拒绝缺失、改写、failed/not_run 证据。顺序编排失败会保留后续 not_run，不能把日志文字当作所有资源类别的通过证据。

P09-11 evidence 中的 absentAssets 是前置交接时的历史事实，不禁止后继 Feature 交付文件；该交接的原始 Phase not_run 不会自动变成通过。前置局部守护因此不再强制未来文件永远不存在，索引和证据摘要校验保留。

本次 Hook 的隔离排错结果单独记录于 Harness 事故报告；这不等于 P09-13 正式 Phase 验收。完整主链 debug 矩阵、真实供应商模型、真实飞书及 Node 22/24/26 验收仍需按正式 Phase 流程执行，未执行保持 not_run。
