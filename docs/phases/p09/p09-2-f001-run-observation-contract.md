# P09-2 / F-001 Run 节点观测契约

入口由 `shiploop-core` 导出：`RUN_OBSERVATION_SCHEMA_VERSION`、`RUN_OBSERVATION_NODE_RULES`、`RunObservationInput/Event/Source`、`projectRunObservation`、`compareRunObservationSources` 和 `runObservationLogFields`。本任务交付内存纯契约与安全映射；已提交事实读取、进度游标及生产钩子由后续任务接入。

## 封套与字段

观测 `schemaVersion: 1` 独立于 StateEvent、RuntimeEvent、公开 SSE、P09-1 日志和数据库版本。原业务事件名、公开白名单和状态机不变。投影只接受 v1；缺版本和未知版本返回 `unsupported_run_observation_version`，未知节点/来源或非法字段返回 `invalid_run_observation`。失败返回值不携带原始输入或异常正文。v1 的未知附加字段被忽略，不能用旧业务事件或 RuntimeEvent 直接替代观测事件。

| 字段 | 类型、可选性与来源 |
| --- | --- |
| schemaVersion、node | 必需；固定版本和 `RUN_OBSERVATION_NODE_RULES` 节点枚举 |
| eventId | 输出必需；`runobs_v1_` 加 SHA-256。首次投影输入可省略；重放提供时必须匹配推导身份 |
| occurredAt | 必需；来源发生时间，规范 UTC ISO（含毫秒）；不采用重放/查询时间，不读取当前时钟补值 |
| source | 必需；下表中的带类型来源、命名空间、源身份和安全整数序号 |
| projectId、phaseId、featureId、taskId、runId、attemptId、sessionId、batchId | 可选 string；复用 P09-1 `LogContext` 和 `projectLogFields` 的安全标识符策略，未知就省略。`run.started` 额外要求真实 runId |
| stage | 输出必需；由节点静态确定为 execution/preflight/scheduling/runtime/verification/delivery/closeout/notification。输入可省略，提供时必须匹配节点；这是执行阶段，独立于需求 phaseId 和 DebugRecord.phase |
| status | 输出必需；受控枚举 running/succeeded/failed/cancelled/paused/retrying/waiting_manual/pending_reconciliation/unknown。输入省略只在节点允许时映射 unknown；没有默认成功 |
| errorCode | 可选 string；复用 P09-1 安全标识符策略，只接收可信代码常量，不从任意异常正文生成 |
| durationMs | 可选非负有限 number，可为小数；已知 0 保留，缺失保持缺失，不用 0 或时间戳差猜测未知耗时 |
| nextAction | 可选枚举 wait/inspect_failure/review_budget/review_configuration/request_resume/request_retry/review_approval/reconcile/inspect_delivery/none；仅供提示，不是 shell、授权或自动操作 |
| confirmation | 仅 run.started 的 execution_entered 和 notification.delivered 的 delivery_confirmed 合法；由可信读取/钩子调用方核验事实后断言 |

可选字段的 undefined 等同缺失；提供 null 或非法类型会拒绝整个事件。未知身份不生成 UUID，不把当前最新 Run/Attempt 填到历史事实中。`batchId` 是执行 Batch；验证批次使用 `source.operationId`，不能混用。身份和 errorCode 仅接收可信元数据，字符串格式检查不能判定任意字符串的业务来源。

## 源身份、水位和重放

| source.kind | 必需来源字段 | 逻辑 eventId 输入 | 比较范围 |
| --- | --- | --- | --- |
| state_event | streamId、eventId、sequence | 来源类型、数据根命名空间、持久源 eventId、node | 同类型、同 streamId 的持久事件 sequence |
| git_operation | streamId、operationId、sequence | 来源类型、命名空间、持久 Git operationId、已观察持久修订 sequence、node | 同命名空间、同 Git operationId |
| verification_batch | streamId、operationId、sequence | 来源类型、命名空间、验证批次 ID、已观察持久修订 sequence、node | 同命名空间、同验证批次 |
| notification_delivery | streamId、operationId、attempt、sequence | 来源类型、命名空间、持久投递 ID、投递尝试 attempt、持久结果水位 sequence、node | 同命名空间、同投递 ID、同尝试 |
| host_hook | hostInstanceId、sequence | Host 实例、实例内单调 sequence、node | 同一 Host 实例 |

`streamId` 是可信数据根的稳定标识，不是目录路径；不同数据库相同源事件 ID 不能相撞。`sequence` 是来源的非负安全整数，未知或缺失则拒绝，不补 0；合法实际 0 可以保留。`attempt` 为正安全整数，属于通知投递尝试，与 Work Attempt 不同。Host 实例每次重启改变身份，实例内共享单调计数，不按节点分别从零计数。

持久业务事件的逻辑身份只由稳定源事件身份和节点确定；读取游标改变、重放时间变化或补齐可信关联均不产生新的逻辑 ID。Git/验证的修订是观察到该节点转换时的持久版本；通知水位使用该次已落盘结果的稳定顺序（可用 `NotificationDeliveryResultRecord.attempt`），不得用重放时最新行的 revision 替代历史水位。通知结果的 `(deliveryId, attempt)` 已有唯一约束。验证 started/finished、Git 后续核对修订可以区分；同一修订重放必须复用原值。

新的 Work Attempt 必须使用自己的持久源事件、验证批次/Git 操作或新的 Host 序号；不能仅改上下文 attemptId 而重用旧执行的源身份。上下文不参与 ID 哈希，避免可信关联补全时改变逻辑身份。哈希使用 JSON 元组编码，不使用可碰撞的分隔符拼接；哈希只用于观测去重，不提供业务幂等授权。

`compareRunObservationSources` 对可比来源返回 -1/0/1，对其他来源返回 null。不同根、来源类型、操作、投递尝试和 Host 实例无全局因果序。相同水位不意味着两个节点是同一事件；同一源事件可投影多个不同节点。occurredAt 不能代替来源水位排序。

## 节点语义

节点及允许状态以冻结的 `RUN_OBSERVATION_NODE_RULES` 为准：

- `run.started`：仅实际进入执行时输出 running，并要求 execution_entered 确认及 runId。排队回执、预算预占、派发意图和单纯 resume 命令成功均不能生成它。
- `execution.preflight.completed`：预检步骤结束；可失败或待核对。预检早于 Run 创建时省略 runId，不向后寻找最新 Run。
- `task.claimed`：已提交认领成功；没有认领事实就不能因为收到命令而输出。
- `session.started/finished`：会话进入执行/结束。finished 只说明 Session 步骤结束，不等于 Task passed。
- `verification.started/finished`：验证批次进入执行/结束；强制 verification_batch 来源。验证成功不等于 Git 提交或推送成功。
- `git.commit.completed/git.push.completed`：各自操作结束；强制 git_operation 来源，status 分别表达成功、失败、取消、待核对等结果。不能从验证通过推断交付成功。
- `feature.closeout.completed`：收尾步骤结束，不能仅凭事件存在或 succeeded 替代负责人审批、Feature 交付事实或 Phase 签署。
- `notification.delivered`：仅已确认投递成功的结果，必须 notification_delivery 来源、succeeded 和 delivery_confirmed 确认。排队、开始发送、超时和未知回执不算 delivered；其他结束结果使用 `notification.delivery.finished` 的 failed/cancelled/pending_reconciliation 等状态。
- `run.pause.requested/run.paused`、`run.resume.requested/run.resumed`、`run.cancel.requested/run.finished`：分别区分请求与已落实状态。暂停请求不确认进程停止，resume 请求不确认执行恢复，取消请求不确认终态。实际恢复才能输出 run.resumed/running；实际终态才使用 run.finished。无法核对的步骤保留 pending_reconciliation/unknown。
- `execution.failed/execution.retry.scheduled/execution.waiting_manual`：分别映射 failed/retrying/waiting_manual。建议重试不自动创建 Attempt，等待人工不解除人工门禁。

`*.completed`/`*.finished` 表示该步骤结束，调用方必须提供或明确保留未知结果。投影函数只验证结构和受控确认，不能替代真实的已提交事实核验；后续采集者仍必须在提交后输出。事件缺失不构成业务成功证明。

## P09-1 日志映射

当前基线 `23384960` 已交付 P09-1 的 `LogContext`、`LogFields`、`StructuredLogger`、`projectLogFields` 和 `createStructuredLogger`；按真实导出适配，未新增日志引擎、Pino 依赖或 sink。

`runObservationLogFields(event)` 会再次验证事件，返回冻结的 `LogFields` 或 null。它是有损摘要，调用者可用 `logger.log(level, event.node, fields)` 写入已有端口：

- 项目/Phase/Feature/Task/Run/Attempt/Session/Batch、stage/status/errorCode/durationMs 和观测 eventId 逐字段映射；source.sequence 映射日志 sequence，持久 operationId 和 Host 实例映射同名安全字段。
- P09-1 顶层没有 nextAction；这里明确将受控建议映射为 `facts.result.status`，它只描述建议动作，顶层 status 始终保留节点结果。没有建议就省略该摘要。
- 日志 event 使用 node；日志 schemaVersion/time 仍由 P09-1 logger 生成，含义分别为日志版本、写入时间。观测 schemaVersion/occurredAt 和完整 source 保留在独立观测事件中，不能从日志摘要反向还原；不挪用已有 sourceRevision 表达数据根，也不把写入时间当成发生时间。

未知 prompt、模型输出、代码、凭据、任意异常 message/stack、请求体、facts 和原始载荷不进入观测事件；仅读取白名单自有数据属性。已知字段 getter、toJSON、Proxy 检查异常、过多字段导致安全失败，未知载荷不递归访问，固定错误码无原文回退。P09-1 安全投影负责共同标量规则，观测层只增加节点和来源的约束。

观测输出 best effort；本契约不更改 required SessionRecorder、停止确认、占用或预算规则，也不新增 SQLite 事实表。未接入生产采集、磁盘、Host、模型或通知渠道。

## 验证范围

`test/modules/diagnostics/run-observation.test.ts` 为纯内存单元测试，覆盖节点/状态、字段、版本、稳定身份、来源水位、未知来源、安全白名单及真实 P09-1 logger 映射。Task 索引在 `test/index/phases/P09/features/P09-2/tasks/F-001.json`。其中既有安全日志、业务事件和 RuntimeEvent 契约文件登记交 Nezha 独立复验；本地通过范围及完整日志见 Harness 的 F-001 runtime-logs 和 progress.md。本 Task 通过不表示 Feature/Phase 或真实业务链路已验收。
