# P03-F07 验证截止时间误判与恢复

## 故障与原因

- Run：`acdb0fd8-4db2-4464-a46c-740222608504`；暂停原因：`verification_parent_deadline`。
- Task：`P03-F07-T008`，核实前置集成基线并形成双入口装配交接。
- 原 Session `eec8e947-5958-4288-bf55-c77d2ef6bbaa` 于 `2026-11-19T01:41:29.646Z` 开始，`01:50:10.986Z` 停止，exitCode=0、水位429、录制缺口0。模型已经结束，但验证尚未开始。
- 真实 Session 开始未投影 Run.started_at；验证与 Feature 收尾退回使用 Run.created_at 计算24小时截止时间，错误地把等待前驱集成的排队时间计入运行时限。Batch 固定截止时间仍为 `2026-11-24T22:57:46.504Z`。
- 正式停止后首次 Host 启动超过120秒预算，CLI回收自有候选。延长受支持的启动等待至300秒后成功。进程采样显示 SQLite 查询耗时；离线查询计划进一步证明，恢复制品的 LIKE 查询只使用项目索引，无法按 Session 路径限制范围。

## 修改

- Session 真实 started 事务中，Run 起始时间取该 Run 所有真实 Session 的最早开始；已有时间不重置，人工暂停状态保留。
- Task 验证和 Feature 收尾兼容历史缺投影数据，从 Session/Attempt 关联读取最早开始时间；不再使用创建时间。没有真实开始时仍受 Batch 固定截止时间限制。
- 恢复查询改用已有 `(project_id, storage_locator, id)` 索引的路径范围，并按路径与ID排序。保留扫描上限和当前 Session 未登记制品的核验，不新增索引或迁移。

## 验证与恢复证据

- Session、实际任务验证及相关回归：4文件40项通过；恢复核对模块：56项通过。新增查询计划测试在旧查询失败，在修复后通过，并验证当前 Session 的未登记制品保留、邻近 Session 排除。
- 构建、Host/CLI smoke、生产边界检查通过，定点 diff 检查通过。全仓 typecheck 已知仍有既有 `test/modules/scheduling/p05-5-f007-resource-query.test.ts:32` 的 SlotRun.id 类型错误，本轮未改该文件。
- 两次必要部署前均通过正式 HostClient 确认没有活动 Session，正式 stop 均确认进程退出、锁可获取、发现信息移除。最终 Host `faa16c86-662b-427b-8da8-00effb31cac4` 正式 ready。
- 启动恢复将旧验证 Attempt 安全标记 interrupted 并释放已核验占用；保留旧 Session、源码、历史和计数。
- 正式 resume 命令 `5a14ee5d-5509-44e2-8339-f1950773c525`，expectedRevision=20，结果 resumed/revision21。
- 新 Attempt `1d7de903-e046-41ae-8a63-da574a7c0abd`；Session `3ecd91df-f530-4dc8-93a9-1821df5f3ae7` 于 `2026-11-19T02:28:23.745Z` 实际 started。Run.startedAt 回填为原首次 Session 时间 `01:41:29.646Z`，没有重置运行预算。
- 新 Session 正常停止后水位67、缺口0；`02:31:25.580Z` 验证完成 `passed/checks_passed/stopConfirmed=true`，随后该 Attempt 正式 succeeded/commit，task_commit 操作 `a3c4d37c-b3ff-4a22-a813-beb2a706ea76` succeeded。
- 后续 Task `task-2d2e80632a51582d235d5ead8e4e70251136bc307c6e54cc4c907eb5cbb4b7a5` 的 Session `1703c4d6-8ea9-4447-b484-713d74e0fbc5` 于 `02:31:30.905Z` 实际 started，录制水位96。该活跃 Session 当前 recordingGapCount=1，不据此宣称录制完整或任务通过。
- 同批 F01-F06 已 succeeded，未重跑已通过 Task；F07 继续执行不代表 Feature 或 P03 验收完成。未直接操作生产 SQLite、删除锁、切换模型或绕过审批。
