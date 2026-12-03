# 历史进程证据离线清理

脚本：`scripts/cleanup-process-evidence.mjs`。这是针对历史百万进程证据的维护工具，不是通用制品保留策略。

## 执行边界

- 先通过 `shiploop host stop` 停止 Host；脚本必须获得真实 writer lock。
- Run 和 Attempt 必须全部终结，Session 必须结束或停止；暂停中的执行也拒绝。
- 只处理至少一天前、内容严格为 `schemaVersion + processIdentity` 的 `workspace_evidence`。
- 活动 PID / 进程组对应的证据保留。
- 扫描所有制品正文和业务表文本中的 UUID，包括解码后的 JSON。引用制品 ID 或 launchId 的证据保留。
- 非 ready 制品、缺失文件、摘要不一致、符号链接、过大正文等使全局引用证明不完整时，拒绝删除。例外仅为从未发布的 failed 记录：正文不存在，且内容摘要和大小均为空；该记录原样保留，不视作可读取的引用来源。
- PRD、对话、任务输入、验收结果、交付结果及其他类型证据不作为删除候选。

## 使用

```sh
node scripts/cleanup-process-evidence.mjs \
  --data-root '/absolute/shiploop-data' \
  --operation-id '<UUID>'
```

默认预览。显式加 `--apply` 才删除；加 `--compact` 在删除完成后检查空间并执行 SQLite VACUUM。
同一操作再次运行会先结算未完成的文件隔离，再重新扫描引用，不沿用过期的引用证明。

独立计划库和结果位于 `maintenance/process-evidence-gc/<operationId>/`。
每批最多 500 条：先验证文件身份并记录隔离状态，移动正文到操作目录，再通过 CAS 和 SQLite 外键约束删除元数据，最后删除隔离文件及空制品目录。
生产事务失败时恢复隔离文件。进程中断后的遗留文件由同一操作恢复；不宣称已通过断电测试。

维护期间自动为缺少索引的制品外键子表建立引用索引，避免逐项删除时重复全表扫描。附件保护触发器保留等价判断，仅增加 `attachment_refs <> '[]'` 过滤及对应的部分索引；原始定义保存在计划库，正常退出时还原。异常中断后同一操作可识别并继续该等价触发器。脚本从不关闭外键或附件引用保护。

完成后检查日志中的 `completed`、制品计数、数据库完整性及实际空间，然后通过正式 CLI 启动 Host。
保留原有升级回滚备份，不自动创建另一份全量备份；计划库保留已删除项的元数据以便审计。
