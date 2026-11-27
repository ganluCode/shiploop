# P09-1 F-006 日志 Task 查询

`debug logs --task <taskId>` 可与 `--batch` 或 `--run` 合用，Batch 与 Run 的 CLI 互斥规则保持不变。仅按 Task 查询时，Core 从 Task、Attempt 和 Run 的只读关联获取 Batch 文件；不读取 Session 正文。记录本身必须包含匹配的 taskId，旧记录不补造身份。多文件按 sequence 取最小页面，`after` 仍是 sequence。

元数据查询最多读取 4097 条 Attempt，超过 4096 条或涉及超过 1024 个 Batch 时以 `debug_identity_limit` 失败，避免返回不完整结果。文件读取保留现有单文件大小限制和轮转提示。日志是诊断资料，不是执行或验收证据。

局部测试使用替身与临时日志；真实认证 HostClient、CLI 子进程和业务 SQLite 查询只读性属于 Phase 集成，当前未运行，现有真实 Host 回归不覆盖完整 Task 历史链。Phase 集成需补齐包含多 Run/Attempt 的业务数据及前后数据库事实对比，不得将本任务局部结果当作该证据。
