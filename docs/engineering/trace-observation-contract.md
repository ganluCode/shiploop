# 执行观测到 Trace 的窄契约

本模块只投影已提交的 P09-2 `RunObservationEvent`，不引入 SDK，不新增业务事件，不替代 SQLite、Recorder、通知或验收结果。公共入口为 Core 的 `TraceObservationPort` / `createTraceObservationPort` / `projectTraceObservation`，映射表为 `TRACE_NODE_MAPPING`。Host/SDK 消费与生命周期缓存属于后续任务。

## 节点与归属

| 节点 | 开始 | 结束 | 父级和身份 | 重试 |
| --- | --- | --- | --- | --- |
| Feature Run | run.started，必须 execution_entered | run.finished | 根；projectId + runId | 新 Run 独立 |
| Task/Attempt | task.claimed 仅表示认领 | 当前事件无完整 Task/Attempt 终态，保持缺失 | Run；project/run/task/attempt | 新 attemptId 独立，不把请求重试当 Attempt |
| Session | session.started | session.finished | 精确 Task/Attempt；另加 sessionId | 请求重试次数未知 |
| Verification | verification.started | verification.finished | task scope → Task/Attempt；feature scope → Run；unknown scope 不猜父级。源批次 operationId | 新批次独立；recovered 不解释为新开始 |
| Git | 无开始事件 | git.commit.completed / git.push.completed | 有 taskId 时精确 Attempt，否则显式 Run；源 operationId，commit/push 各自独立 | 不从完成次数推测重试 |
| Closeout | 无开始事件 | feature.closeout.completed | 显式 Run；源 operationId（或来源仅有 state event 时身份缺口） | 新收尾操作独立 |
| Notification | 无开始事件 | notification.delivered / notification.delivery.finished | 显式源 Run；delivery operationId + attempt + claimGeneration；源 eventId/channelId | source.attempt 是投递尝试，不是业务 Attempt，也不是已知 retryCount |

preflight、pause/resume/cancel request、paused、retry scheduled、waiting manual、execution.failed 是点事件，不代表 Run 起止。预检无 Run 时独立保留缺口。`task.claimed` 的 succeeded 仅表示认领成功，Session 的 succeeded 也不代表 Task/Run 通过。所有节点 status、confirmation、runtimeStatus、stopConfirmed、recordingComplete、deliveryOutcome、closeoutStatus 的业务含义沿用 P09-2；no_change、reconcile_required、waiting_manual 等不得强制转成 Span OK。Span 状态说明只能取静态受控分类，禁止异常正文。

## 字段来源和可选性

| 字段 | 来源及未知规则 |
| --- | --- |
| projectId/phaseId/featureId/taskId/runId/attemptId/sessionId | 已冻结的事件上下文，可选；绝不查询 latest Run 或采用 worker 当前 Run 补归属 |
| phaseId / stage | phaseId 是需求 Phase 身份；stage 是 P09-2 执行阶段；debug phase 是 start/end/error，三者不得互换 |
| operationId | 非 state/host 来源的 source.operationId；verificationBatchId/gitOperationId/deliveryId 按源类型别名映射 |
| verificationBatchId/gitOperationId（Closeout 引用） | P09-2 Closeout 冻结引用；只是来源引用，不当父级或新操作 |
| channelId / 源事件 | notification source.channelId/source.eventId；deliveryId 来自 operationId，不能把 source.eventId 当投递身份 |
| provider/model | 当前 P09-2 Event 未提供；本投影缺失。未来仅由可信 Runtime request.strategy/实际 fallback 事实提供，不读文本 |
| status/errorCode/durationMs | Event 原值；未知结果保持 unknown；耗时缺失不写 0；导出仅保留安全字段 |
| retryCount | 当前 Event 无该字段，保持缺失；以后只能来自可信原生请求重试事实，不从 Attempt ordinal 或投递次数推算 |
| eventId / 水位 | 原 eventId 不重新哈希；source.sequence 原水位。只有 compareRunObservationSources 可判断同源先后，禁止跨源总排序 |

业务身份和源信息属于本地映射契约，不能把整个 TraceObservation JSON 直接交给 exporter。导出端仅消费 `spanName`（固定 shiploop.kind，最大 32 字符）、已过滤的 events 和 `projectTraceExportFields`；额外业务/source 身份必须同样执行该边界。没有合法父身份的逻辑节点保留 source_gap，不能创建虚构父 Span。

## 安全和日志兼容

业务 runId、eventId、UUID debug spanId/parentSpanId 与 OTel 身份独立。SDK 必须生成非零 32 位十六进制 traceId 和 16 位 spanId，禁止截断 runId/UUID。可信装配在精确匹配完整业务身份后才可传 TraceContext.otel。`traceLogCorrelation` 保留原 spanId/parentSpanId（debug），新增 traceId/otelSpanId；不得覆盖旧字段。structured logger 的实际附加字段接线在后续日志装配任务完成。

导出属性只允许 project/phase/feature/task/run/attempt/session、provider/model、status/errorCode、非负安全整数 durationMs/retryCount。每个字符串最多 128 ASCII 字符，字段名固定，总输入最多 64 键，输出最多 13 字段；不截断敏感值。资源属性只允许 service.name=shiploop、service.version；SDK diagnostics 只允许固定 diagnosticCode：disabled/dropped/export_failed/shutdown_failed/invalid_configuration。事件名取固定 P09-2 node（最多 64 字符），每次投影至多 1 个事件；事件属性同一白名单；不生成动态状态说明、异常事件或任意事件正文。getter 不执行，未知字段不递归遍历。

禁止 prompt、模型输出、工具正文、代码、文件路径、凭据、远端 URL、任意异常 message/stack，以及 SDK 自动资源环境/配置原文进入名称、属性、事件、状态说明、资源和 SDK 诊断。可信 provider/model、版本和身份字段必须来自注册目录/机器身份，不能由 Agent 正文提供。不要向本边界塞入完整 Runtime 请求。

## 重复、时间缺口与恢复

纯投影无状态、无去重副作用；重复 eventId 得到相同投影。消费者必须按原 eventId 去重，在相同 source 身份域内使用原水位，记录内容冲突为 source_gap；完成先于开始时保留有界等待或缺口事件。Task/Session 旧 Attempt 迟到不得覆盖当前节点；不同 source 的 sequence 不可比较。晚到已结束根可使用仍可信且有效的显式上下文，无上下文不补造原根。投递 delivered 与 delivery.finished 如同一逻辑尝试必须使用 logicalKey 结束一次。

只有可信起点且早于终点才形成已知区间；只有终点时，仅可信非负安全整数 durationMs 可重建区间并标 reconstructed。否则只输出缺口节点事件，无虚构耗时。队列时间、心跳缺失、观察时间、Host 停止都不是成功或开始证据；未知状态不补成功。

采样丢弃允许保留合法未采样上下文关联日志，不导出伪造 Span；不得重试业务来补采样。缓存实现必须有限（建议活动/结束/去重各不超过 1024，结束/去重最长 5 分钟）；淘汰后允许保留缺口，不声称永久恰好一次。该数量和期限为观测缓存边界，不改变业务预算。

暂停/重启后，只有可信保存并核验过业务归属的原 OTel 上下文可 parent/link。缺失或非法时输出 recovery_fragment + context_untrusted，业务 runId 不变；不声称完整原 Trace。上下文匹配由可信装配负责，不能把 AsyncLocalStorage 当跨进程传播。纯映射不持久化上下文、不增加 SQLite 表、不重放工具或投递。

## 验证边界

本任务入口 `test/modules/p09/f03/t001.test.ts` 验证映射契约。保留原适用回归 `test/modules/diagnostics/execution-debug.test.ts`、`test/modules/runtime/p03-6-runtime-execution-contract.test.ts`；按最终 diff 决定是否需要运行。Node 22/24/26、真实 Host/SQLite/Git/进程、OTLP、并发、暂停恢复、故障和性能对照沿迁移设计 F-010～F-013 留给 Core 的 Phase 检查；局部测试不替代这些证据，未执行为 not_run。
