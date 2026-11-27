# P09-1 F-005 运行诊断装配

Core 每个装配实例创建一条有界 Pino 运行诊断队列，Host 和执行进度使用其子 logger；原 Batch 文本/JSONL 与 debug 查询、轮转保持独立。CLI 和受监督 Runner 是独立进程，各自创建同一适配器的进程本地实例。运行诊断写 stderr，CLI 结果和 Runner 协议仍写 stdout；不读取认证头、模型消息或原生会话历史。

可信 `CoreApplicationOptions.logLevel` / `HostStartOptions.logLevel` 接受 `trace`、`debug`、`info`、`warn`、`error`、`fatal`，默认 `info`，非法值在对应入口的 I/O 前拒绝。该配置与既有 debug 开关独立；关闭 debug 不关闭普通级别诊断和 Batch 简易进度。进程内部以现有安全字段投影生成结构化记录，日志失败不改变工作结果，队列关闭有界且重复调用安全，关闭包装流不会关闭调用方的 stderr。

Host 正常收尾遵守原停止确认后关闭 debug、Core 和运行日志；启动失败时先停止已装配的 Work，关闭 debug 和 writer，最后等待运行日志关闭。Work 停止未确认仍遵循既有隔离规则，不借日志收尾释放占用。Runner stderr 按既有监督策略不保留任意内容；该日志通道不作为 Runtime 协议或审计事实。

CLI 通过 `shiploop-host/logging` 窄子路径引用同一日志适配器，避免加载 Core 组合根并维持 CLI→Host→Core 的包依赖方向。日志仅为辅助诊断，SessionRecorder 的 required 策略不变。
