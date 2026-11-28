# P09-1 日志使用与验收交付

## 使用与诊断

结构化记录含 `schemaVersion: 1`、UTC `time`、`level`、`event`，Pino 输出另含 `severity`。可用上下文包括 projectId、phaseId、featureId、batchId、taskId、runId、attemptId、sessionId、stage、status、errorCode 和 durationMs；未提供的身份不会凭空补造。`phaseId` 是业务 Phase，debug 记录的 `phase` 是 start/end/error/decision，`stage` 是执行阶段。投影仅输出允许的安全字段，不输出 prompt、模型正文、凭据或异常正文。完整契约和 Token 空值含义见 [结构化日志契约](p09-1-f001-structured-log-contract.md)。

可信装配的 `CoreApplicationOptions.logLevel` 和 `HostStartOptions.logLevel` 支持 trace/debug/info/warn/error/fatal，默认 info，非法值拒绝。运行诊断写 stderr；CLI 结果和 Runner 协议使用 stdout。这个级别配置与 `shiploop debug on [--project <projectId>]`、`shiploop debug off`、`shiploop debug status` 的持久开关独立；debug 关闭不会关闭普通运行诊断及 Batch 文本/JSONL 进度。日志不是业务状态或审计事实。

使用 `shiploop debug logs --run <runId> --task <taskId> --limit 100 --json` 按 Run 和 Task 交集查询；也可只指定 `--task`，或以 `--batch` 代替 `--run`。`--batch` 与 `--run` 互斥，`--after` 是 sequence 游标，limit 为 1..200，支持 `--follow`。Task 查询通过只读关联寻找 Batch，历史记录缺失 taskId 时不会推测身份。跨文件排序及限制见 [Task 查询](p09-1-f006-debug-task-query.md)。旧 schemaVersion 1 记录继续读取，新字段可选；轮转或残缺尾行可能造成历史缺口，CLI 在游标落到已轮转范围时提示 `debug_history_rotated`，不能将缺失记录当作未发生。

日志辅助输出故障不改变业务结果。Pino 适配器的 `status()` 提供 queued、queuedBytes、dropped、writeFailures 和受控 lastError；debug writer 也维护失败统计。队列有界，写入、投影、轮转、关闭或超时可能丢失尾部；flush 不承诺 fsync。生产运行日志是 best effort，不保证所有内部统计均通过 CLI 暴露；必要时查看 Host stderr 及受控 debug 状态，不能以没有错误输出证明无丢失。强制 Recorder 的失败处理独立，不能因辅助日志容错放宽。

## 范围与证据

- F-008 局部索引：`test/index/phases/P09/features/P09-1/tasks/F-008.json`；本地运行新范围检查和已有 CI 配置的 node-matrix case，其余 CI 回归交独立 Verifier。
- Feature：`test/index/phases/P09/features/P09-1/feature.json` 登记 F-001～F-008。受信 `task_union` 按项目和文件/稳定 case 合并去重；全文件选择覆盖同文件 case。不得把 Feature 集合当作 Phase 或全仓结果。
- Phase：Feature 并集加 `phase-integration.json` 的四个真实跨层场景、受影响回归、类型检查及构建；相同文件和 case 去重一次。四场景的具体证据、隔离与串行命令见 [F-007](p09-1-f007-logging-integration.md)。各版本应在干净受测提交分别保存完整输出、退出码、Node/npm、commit 和场景证据，覆盖 Pino 加载/输出、有界关闭、debug 开关、轮转和查询；失败和缺失分别记录 fail/not_run。不得以 CI 定义代替实际运行。
- 对照 P09 起点 `1c5d7178` 的生产 diff：SQLite 变化为进度查询与摘要接线，未改 schema/迁移；Host/Runner 生命周期及 debug 文件接线有变化。Feature 索引已登记 Host、Runner、进度、debug 及协议回归；Phase 四场景覆盖真实 Git、SQLite、进程、重启和故障。没有修改 Git/worktree 基础实现、锁、调度或恢复机制，故不额外扩大相应历史基础矩阵；若后续 diff 改变应重新评估。全仓历史回归 not_run。

## 当前交付状态

Pino 锁定 **9.14.0**，MIT；锁文件和已安装包元数据为依据。代码交付以本 Task 提交为准；局部测试结果见 Harness F-008 runtime-logs，独立 Feature 门禁 pending，Phase 集成 not_run。macOS Node 22.19.0、24.14.1、26.7.0 的本次 Phase 日志矩阵、类型与构建证据均 not_run；Node 26.7.0 当前本机未发现。此前 Task 的局部 Node 22 结果不能替代本次三版本 Phase 实测。负责人签署和 Phase 通过均未声明。
