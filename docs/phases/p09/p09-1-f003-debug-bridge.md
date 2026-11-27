# P09-1 / F-003：debug 接入统一日志

`createExecutionDebug` 通过 F-002 的 Pino 适配器输出，使用其单一有界队列（1024 条、16 MiB），目的流继续写入受管 `logs/debug/<batchId|host>.jsonl`。普通诊断为 `level=debug`，错误为 `level=error`，同时保留旧 `schemaVersion=1`、`phase`、`sequence`、span 身份、Host/源码身份及显示编码。Pino 的 `severity` 为追加字段。调用方提供的 provider/model/stage/status/errorCode 等安全上下文会继承或覆盖；instrument 的已知 stage 也会绑定。

统一投影增加显式 `debugCompatibility` 选项，仅 debug 装配启用。它保留既有诊断 facts/error 字段白名单（包括 reason、revision、SQLite 约束、cause 与原生 Error 名称），继续执行统一的描述符、循环、深度、节点和大小检查；普通日志的投影规则保持原有范围。前置 debug 摘要也只读取数据描述符，跳过 getter/序列化器、限制遍历并拦截代理异常。失败不替换业务返回值、原始 Promise 或异常。

保留默认关闭、项目筛选、原子配置持久化、目录 0700/文件 0600、NOFOLLOW、轮转数量/单文件/总量/保留期和失败统计。关闭配置返回前等待已接受记录的 flush；新 debug 事件随后不入队。正常日志和进度 writer 独立运行。辅助 flush/close 继续使用 Pino 的有界等待语义，不承诺 fsync 或失败后的尾部持久化。

等待抑制按 Project/Batch/Run/Task/Attempt/event 隔离，修复首次无 facts 时误访问空缓存的问题。文件追加前检查旧尾行并补分隔符；读取跳过损坏行（包括 JSON null），按轮转代数和 sequence 分页，不再将 mtime 当作 sequence 的上限或复用旧字节偏移。查询逐行扫描所选保留文件，页内存和文件大小仍有界；没有扫描 Session 或正文档案。

本地 Node 22.19.0 最终定向验证：四个 diagnostics 文件 **31 项通过**，其中新增桥接临时文件场景 8 项，新增统一兼容投影场景 1 项。覆盖 Pino 封套、热开关与项目配置重开、正常/进度输出、双 Run/Task 屏障交错及嵌套、原始 Promise/异常、活跃 span、等待抑制、旧新记录轮转分页、残缺尾行/错误 mtime、权限/磁盘限额/过期清理、文件/目录/轮转符号链接、失败后继续写入、恶意输入及投影丢弃统计。

证据位于 Harness `verifications/F-003/runtime-logs/`：初始 RED `test-gqakt1j9.log`；扩展 RED `test-lafgysic.log`；最终 GREEN `test-3wbsinpv.log`（均有真实退出码与 JSON 旁文件）。Core 独立类型检查通过 `test-sxdjantd.log`；模块边界通过 `test-lchn165m.log`（695 文件、0 诊断）。根类型检查 `test-nctk3pe1.log` 仍仅报基线缺少 `packages/host/dist/locking/writer-lock.js`，未扩大到 Host 构建。

Task 索引还登记 progress 与边界测试文件，交 Nezha 独立复验；这两个文件未本地作为测试运行（边界脚本已单独通过）。真实 Host 热切换/重启/跨层分页、真实执行闭环、Node 24/26、全仓和 Phase 验收均为 **not_run**，由后续 Phase 集成另行验证。本 Task 没有模型请求、业务数据库迁移或状态改写；本地通过不代表 Feature/Phase 验收通过。
