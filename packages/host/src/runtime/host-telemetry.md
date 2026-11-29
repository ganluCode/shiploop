# 可信 Host 观测适配器

`createHostTelemetry` 由可信 Host 装配调用，不从 Agent 文本或业务请求读取 Collector 和认证。缺省关闭时不构造 SDK provider/exporter、网络或导出计时器，也不使用全局 tracer。启用使用实例独立 BasicTracerProvider、静态 service.name、显式采样及有界 BatchSpanProcessor；不注册全局 provider/context manager，不使用环境资源探测或自动插桩。后续生命周期与业务 Span 接线由本 Feature 后续 Task 完成，本 Task 不改变正式 Host。

OTLP transport 通过锁定版本官方 `OTLPExporterBase`、`createOtlpHttpExportDelegate` 和 `JsonTraceSerializer` 显式组装。没有使用会合并 OTEL 环境认证头的 legacy 配置转换入口。Collector URL、完整认证头、并发1、禁用压缩/keep-alive、超时全部显式提供。SDK 内部网络重试受单次总导出时间约束，本适配器不另加重试。公开 status 仅含累计失败/丢弃计数与受控原因，异常值不外传。

默认队列、批量、采样、间隔、导出及关闭时间必须由显式配置提供并经过范围核验。导出 callback 超时、同步抛错和异步拒绝均降级；关闭幂等且有单独预算。业务调用无需等待 export，未知指标不伪造。关闭时现有导出由 SDK timeout/shutdown 终止；本地内存 exporter 与假时钟回归不代替真实网络退出验证。

依赖依据本地已安装 package.json/许可证核对：api 1.9.0；resources/sdk-trace-base 2.2.0；OTLP transport/transformer/exporter 0.208.0；均 Apache-2.0。除 API 的 >=8 外，Node engines 为 ^18.19.0 或 >=20.6.0，涵盖本项目 Node22/24/26 声明范围。实际执行了 Node22.19.0 局部测试，Node24/26 与真实 Collector 故障/进程退出矩阵仍待 Phase 验证。

局部入口 `test/modules/p09/f03/t002.test.ts` 覆盖默认关闭、内存导出、采样0、无全局污染、配置拒绝、构造/导出/关闭失败、有界挂起与队列丢弃。
