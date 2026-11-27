# P09-1 / F-002：Pino 输出适配器

`shiploop-core` 运行时依赖锁定 `pino` **9.14.0**，许可证 MIT（见 `node_modules/pino/package.json` 与锁文件）。该版本未声明 `engines`；锁定的相关依赖中有声明的最低 Node 要求均不高于 Node 14。仓库支持范围仍为 Node ^22.19.0、^24.14.1、^26.7.0；这些元数据不等同于三版本实测，本任务本地仅在 Node 22.19.0 验证。

`shiploop-core/assembly` 导出 `createPinoStructuredLogger`。输入仍由 F-001 投影；Pino 不使用错误序列化器处理调用方对象。输出 JSON 每行含契约字段及 Pino `severity`，级别过滤在安全投影之后。目的流最多一个写入进行中，队列同时限制记录数和 UTF-8 字节数；满时丢弃新记录。状态只暴露受控错误码和计数，不记录异常正文。flush 等待已接受写入的回调；close 禁止新写入、等待排空后结束目的流。各等待有超时，close 重复调用返回同一结果。失败或超时不保证尾部持久化；超时后进行中的写入仍可能完成。flush 不代表 fsync。目的流持续保留 error 监听以包含迟到错误。

本 Task 的内存/故障流测试不证明进程退出、磁盘写入或实际轮转；既有 writer 的生产接线和阶段实测由后续任务完成。
