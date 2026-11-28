# Run 核心链路 Debug 操作手册

Debug 默认关闭。开关是数据根下 `host/debug.json` 的 Host 运维配置，立即生效，不改变项目 YAML、计划摘要、审批、预算或 Run 状态。修改后重启仍保留。不要手改生产 SQLite 来开关。

```bash
shiploop debug on --project <projectId> --json
shiploop debug status --json
shiploop debug logs --batch <batchId> --limit 200 --json
shiploop debug logs --run <runId> --follow
shiploop debug off --json
```

数据根不是默认位置时，每条命令追加 `--data-root /absolute/path`。`debug on` 不传 project 表示全部项目；`debug logs` 不传 Batch/Run 表示 Host 级日志。`--follow --json` 为逐页 JSON 行；非 follow 只返回一页，通过 `--after <cursor>` 获取后续页。Ctrl+C 返回 4，只停止观察，不停止 Host/Run。

## Run 节点查询与缺口

```bash
shiploop debug logs --run <runId> --limit 100 --json
shiploop debug logs --run <runId> --observation-after <eventId> --limit 100 --json
```

响应 `observation` 与 `records`、数字 `cursor` 分开；节点分页使用 `observationCursor` 和 `observationTruncated`，按逻辑 eventId 稳定排序，不是业务发生顺序。分页期间可能新增或轮转，需重新核对。节点为 schemaVersion 1，包含 node、occurredAt、source、eventId、stage、status 及可用的 projectId、phaseId、featureId、batchId、runId、taskId、attemptId、sessionId、executionVersion、errorCode、durationMs 和 nextAction；验证、Git、Session 和收尾另带受控专用字段。nextAction 只是提示，不是授权或命令。

来源映射：认领、Session 和控制等来自持久 state_event；验证来自 verification_batch；提交/推送来自 git_operation；Feature 收尾来自 closeout 回执；通知来自 notification_delivery；启动、预检和确认后的暂停/恢复使用提交后的 host_hook。逻辑 eventId 用于同一来源事实去重；source.sequence 是来源水位，仅同来源可比较，host_hook 还受 hostInstanceId 限定，不能把跨操作、跨来源、跨进程序号排成全局时间线。重放保留原来源身份；身份冲突、旧格式、损坏、截断、轮转或缺失均应作为 gaps 核查，不能从缺事件推断未执行。

摘要 `diagnostic_interpretation` 将 Run 持久状态与各 Task 业务快照、依赖及可比较来源节点结合；不同来源可并列，当前/阻塞节点是保守解释，不以最后一条日志判定 DAG 终态。Task 快照可能包括该 Run 未执行的 Task，多次 SELECT 非原子；节点超过摘要上限仍可分页，但不生成误导性摘要。`observation` 完整度始终为 partial。SQLite 是业务事实权威，日志健康/完整度和业务成功分别判断；Runtime 或 Session 成功、存在节点、日志写入成功都不等于 Task 验收或 Feature 交付。详见 [查询契约](../phases/p09/p09-2-f009-run-query.md)。

## 存储和健康

- `logs/debug/<batchId>.jsonl`：每个 Batch 一份，不复制成各 Run 文件；用 runId 检索。
- `logs/debug/host.jsonl`：尚无 Batch 的命令、Host 操作和全局恢复。
- 默认每文件 20 MiB、每组 5 份、合计 500 MiB，保留 7 天（写入时执行轮转/清理）。仅清理 Debug 文件，不动会话、制品、流程日志或锁。
- 内存队列最多 1024 条；一条最多 16 KiB，异步合并落盘；这些边界只影响 Debug，不限制模型/任务输出。
- `debug status` 展示 queued、dropped、writeFailures、lastError 和当前最多 64 个活动操作。写失败不改变业务结果，核对这些计数后才能认为日志完整。

## 字段和阅读方法

每条记录包含 schemaVersion、time、sequence、hostInstanceId、sourceRevision、event、phase 及适用的 commandId、projectId、batchId、runId、featureId、taskId、attemptId、sessionId、operationId、可读编码。

sourceRevision 包含 Git HEAD 与构建 JS 摘要；HEAD 相同但未提交修复不同的构建也可区分。源码测试模式显示 source-worktree，不能当作正式部署版本。

phase=start/end/error、spanId 和 parentSpanId 关联开始、结束和错误；durationMs 表示耗时。开始没有结束时，先看 status.active 的 elapsedMs，再核对正式进程/执行诊断，不据此直接 kill 或释放租约。

phase=decision 记录门禁和事实变化。相同决策在 30 秒内合并，随后以 repeatCount 汇总。state.event 的 pending_commit 表示事务中拟写事件，只有对应 sqlite.transaction 的 end 才说明该事务返回成功；error 代表该事务未成功，Debug 不冒充持久证据。

| 事件前缀 | 排查问题 |
| --- | --- |
| entry/command | 启动授权、预检、幂等、配置/审批/输入拒绝 |
| scheduling/task | Run 状态、DAG 就绪、认领、准备与后台交接 |
| integration/batch | 前驱交付、固定基线、确定性合并、组合检查 |
| runtime/process | 实际 provider/model、进程持续时间、退出/停止确认 |
| verification/feature | 检查选择、验证完成、Feature 修复轮次和交付 |
| git | Git 子操作、预期/实际 SHA、推送与只读补确认 |
| resume/startup/recovery | 预算维度、owner/version、租约、隔离与停止缺口 |
| notification | 事件投影、投递、transport 回执或 skipped |
| cleanup | 清理评估、资源保留和最终处理 |

错误保留安全的 name/code/reason/operation/exitCode/stopConfirmed/cause 链。标准 SQLite 约束异常额外提取安全表/字段名。Git stderr 只用于分类 authentication_failed、dns_failed、remote_rejected、connection_failed，正文不落盘。

日志不记录完整 Prompt、模型回复、Session 正文、工具结果、SQL、环境变量全集、凭据、Git URL 或任意异常原文。不额外请求模型，不扫描会话历史。历史已丢失的原因无法由新日志补回。

gate 对应 docs/engineering/run-flow/index.html 的判断 ID；优先在 flow-data.js 查询语义，再用本次日志与正式 control/recovery/schedule、制品和 Git 事实核对。
