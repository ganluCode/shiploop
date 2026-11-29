# P09 F03 T008 用量映射

正式 Run 工作树中的任务交付补齐；不部署或重启正式 Host。

- 复用 Feature 报告的单次一致读、不可变结果制品校验、历史实际路由和 usage-normalization。Session 分组在同一规范化集合上执行，不重新独立去重，不消费额外 Recorder 流。
- Session/Attempt/Run 的正式终结进入只读用量读取，映射 input/output/cacheRead/cacheWrite/reasoning/providerTotal、basis、coverage、accounting、normalization 和 completeness。未知及不安全整数缺失并带 gap；不把缓存或推理数机械叠加总数。
- scope 和 overlapping 明确各层为重叠视图。单模型保留原 provider/model；多模型保留 multiple 标记，不伪造单一归属。businessAttemptCount 是该范围的历史业务 Attempt 数量；没有可信请求重试事实时 requestRetryCount 缺失，不写零。
- 读取最多并发 32（可随 observer 容量收窄），1 秒未完成即以 gap 结束 Span；超时的底层读取仍占容量直到完成。失败、关闭和容量不足均不阻塞业务，Span 最多结束一次。保持原终态和发生时间。
- 报告增加 sessions 用量投影，Host 线协议同步识别。唯一现有报告口径补齐是：无 Runtime 最终结果时，将已确认 Attempt usageSummary 的缓存值和包含关系带入原规范化输入；缓存为唯一已知字段时也保留。未改变规范化去重、累计差分或缓存/推理计算规则。

## 验证

- T008 局部 12 项通过，正式 scoped-check 收集 12 项。
- 选定 F03 T004–T008、Runtime 用量、Feature 报告 Core/Host/CLI 回归共 67 项通过。
- Core/Host 源码及 T008 定向类型检查通过；生产依赖边界 725 文件通过。
- F03 全部局部加原用量/Host 报告回归中 83 项通过、1 项历史失败：T003 的 collects queued, real entry, committed Attempt and actual Run termination through the real progress collector，在第 242 行仍期待 active=1，而 T004 已增加独立 Session Span，实际为 2。未修改 HEAD 临时归档副本 /private/tmp/shiploop-t008-baseline.IaO8XI 完全同名同断言复现。未把此结果报告为全套通过。
