# P09-1 / F-001 结构化日志契约

本 Task 提供 Core 的供应商无关端口与安全投影，不依赖 Pino，不接入生产输出或修改执行状态。入口从 `shiploop-core` 导出：`StructuredLogger`、`StructuredLogSink`、`createStructuredLogger`、`projectLogFields`、`summarizeLogTokens`。

## 记录和上下文

`log(level, event, fields?)` 向 sink 提交冻结的 `StructuredLogRecord`。必需封套字段为 `schemaVersion: 1`、UTC ISO `time`、`level`、`event`。严重程度从低到高为 `trace/debug/info/warn/error/fatal`；过滤、输出和持久化由适配器负责。事件名是调用方定义的稳定标识，匹配 `[A-Za-z][A-Za-z0-9_.-]{0,160}`，不得从内容正文生成。

`child(bindings)` 在创建时复制并冻结获准上下文；覆盖顺序为父级 < 子级 < 单条记录。子级不会修改父级，调用后的原对象修改也不影响已绑定值。未提供身份就省略，不生成假的 Run/Attempt 等身份。非法类型、安全格式不符的标量被忽略，也不会抹除继承值；不安全对象投影失败则丢弃整条记录。不安全的子 logger 保持禁用，其后代不能重新启用。

支持 `projectId/phaseId/featureId/taskId/runId/attemptId/sessionId/provider/model/stage/status/errorCode/durationMs`，保留 `batchId/operationId/commandId/featureCode/taskCode/hostInstanceId/sourceRevision/spanId/parentSpanId`，另可关联 `invocationId/requestId/eventId` 和非负安全整数 `sequence`。身份、供应商、模型和状态等字符串只接受至多 256 字符的 ASCII 标识符，禁止空白、URL、上级路径及常见凭据前缀；`durationMs` 为非负有限数。这里的值必须来自受控 ID、模型标识或代码枚举，不能把正文、用户输入或凭据重新命名为这些字段。

三个字段的含义独立：

| 字段 | 含义 | 示例 |
| --- | --- | --- |
| `phaseId` | 需求层级 Phase 身份 | `phase-one` |
| `phase` | 既有 DebugRecord 诊断阶段 | `start/end/error/decision` |
| `stage` | 执行阶段 | `runtime/verification/delivery` |

`DebugRecord` 的新增字段全部可选，原 `schemaVersion: 1` 封套、必需字段及 `phase` 含义保持兼容。`DebugScope`/`debugScopeFrom` 追加识别 `phaseId`。本 Task 没有替换既有文件读取器；新投影可接受旧记录的受控字段，并为新写入生成新时间。日志版本独立于业务事件与数据库版本，无迁移。既有 debug 写入/读取行为登记为独立回归；生产 debug/进度/HostClient/CLI 的统一接线留给后续 Task。

## Token 摘要

`summarizeLogTokens` 接受已有 `usage-diagnostics` 的 `measurements/coverage/accounting`，将六个维度一对一投影到 `tokens.input/output/cacheRead/cacheWrite/reasoning/providerTotal`。每个维度仅保留 `value/coverage/accounting/normalization`，摘要同时保留整体 `coverage/accounting`；不复制原始用量来源对象或引用列表。

- `value: null` 表示该维度明确不可得；缺失的维度和值也投影为 null，不填成零。
- `unknown` 表示口径、覆盖或归属未确认；缺失口径默认 unknown。
- `partial` 表示仅覆盖声明范围的一部分；保留来源声明，不提升为 reported。
- `reported` 仅表示来源声明的覆盖；某个维度仍可能明确为 null。已知的 `0` 保留为 0。
- `incremental/cumulative` 及归一化状态逐项原样保留。非法枚举、负数、非整数或非有限 Token 数导致映射返回 null；若直接出现在记录的 tokens 中，则整条记录丢弃。

没有计算 `totalTokens` 或估算费用。缓存可能已包含在 input，reasoning 可能已包含在 output，providerTotal 也可能重叠。日志不驱动业务用量，不从日志重累计，不把 Task/Run/Feature/Phase 等重叠汇总相加；去重与恢复历史基线仍由已有用量事实源负责。不能映射时返回的 null 是失败标记，不是零用量；调用方应省略 tokens 或记录固定诊断码。

## 安全投影和失败

绑定和单条字段采用相同的上下文字段白名单。额外 `facts` 仅允许受控上下文、指定计数（如 count、queued、retryAttempts、testCount、passed/failed）、指定布尔量（allowed、confirmed、enabled 等）、HTTP statusCode、exitCode，以及 `result/results/checks` 子摘要、`reasonCodes/featureIds/taskIds` 标识符列表。未知键不进入输出，也不遍历其内容。数组中的子摘要按相同规则处理；不接受嵌套数组。顶层或子摘要的 Error 仅提取获准 `code` 与 `cause` 链；任意 `message/stack/name`、prompt、模型输出、代码正文、请求体、环境与认证信息不会被透传。

仅读取自有数据属性，不调用输入 getter 或 `toJSON`，不读取继承属性。V8 的 Error.stack 可能是延迟 accessor，因此 message/stack 在读取 descriptor 前就被排除。其他 accessor、自有 toJSON、Proxy 检查异常、循环引用或限额超出会使投影失败，丢弃整条记录，不输出部分原始数据，也没有原文回退。

限额为每对象 96 个自有键、数组 32 项、标识符 256 字符、遍历深度 6、总遍历节点 512、最终安全 JSON 16 KiB。忽略的未知正文不参加递归；进入白名单的超长字段会失败。投影只序列化已分离的安全摘要以核对最终大小，不序列化输入对象。

`projectLogFields` 仅返回冻结的成功摘要或 `{ok:false, code:'log_projection_failed'}`。logger 的 `onDrop` 只得到 `log_projection_failed` 或 `log_write_failed`，供适配器计数，不携带异常正文。sink 同步异常、异步拒绝、时钟异常和 onDrop 自身异常均被包含，不改变业务控制流。

## 验证范围

新增 `test/modules/diagnostics/structured-log.test.ts` 的 10 个稳定 case 均为内存单元测试，覆盖字段校验、上下文不可变与覆盖、旧契约、Token 空值/口径、安全负例、循环数组/总量边界、同步及异步失败。不启动 Host、业务数据库、Git 或真实模型。

仓库 Task 索引见 `test/index/phases/P09/features/P09-1/tasks/F-001.json`。既有文件日志与用量契约回归仅登记，交 Nezha 独立验证；本地聚焦通过不表示 Feature/Phase 验收通过。
