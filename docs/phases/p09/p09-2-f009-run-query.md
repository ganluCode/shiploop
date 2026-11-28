# P09-2 F-009：Run 诊断查询

`shiploop debug logs --run <runId>` 继续使用既有 Host owner 认证和 debug 日志响应；响应新增 `observation`，与原 `records`/数字 `cursor` 独立。普通 Run 节点由既有进度采集器写入 P09-1 结构化 Batch 日志，不依赖 debug 开关。Run 已存在且身份匹配的预检也写入该日志；尚无 Run 的预检仅保留在原操作日志，不能自动冒充某个 Run 的历史。

新增来源字段仅包含经观测契约验证的来源类型、身份、水位、发生时间和必要确认。读取端只读取该 Run 对应 Batch 的保留日志，拒绝不匹配的项目、Feature、Run 或 Batch；不返回任意正文。旧格式、损坏行、部分尾行、读取失败、缺失及不可确认的轮转历史标为缺口。事件按稳定 ID 去重，冲突身份拒绝；同来源水位才可比较，不比较跨来源或跨进程数字。按事件 ID 稳定分页，不表示因果顺序：`observationCursor` / `observationTruncated` 配合 `--observation-after <eventId>` 读取后续页。分页间日志可能旋转或新增，须重新查询核对；完整性始终为 `partial`。

摘要标注 `diagnostic_interpretation` 和状态来源；Run 持久状态是权威，未识别或尚未实际执行的状态为 unknown。每个 Task 展示当前业务快照状态、依赖、该 Run 最新 Attempt 及可比较来源的成功/活动节点；不同来源并列，不以最后一条日志决定整个 DAG 的终态。Task 是当前 Feature 范围快照，可能包含该 Run 未执行的 Task；读取由多个 SELECT 组成，并非原子快照，均在 gaps 明示。状态与节点冲突、终态缺失和超过有界摘要容量均显示缺口。`nextActions` 只是受控提示，不授予操作权限。超过 512 个节点时保留分页读取，但不计算可能误导的节点摘要。

本任务局部验证使用替身快照、HostClient 和 CLI，以及临时受控日志；真实 Host 认证、进程、SQLite 只读和日志落盘属于 Phase 验证，不因本任务局部测试通过而视为通过。较广回归由任务索引交独立 Verifier。索引中的 `test/modules/host/execution-debug.test.ts` 启动真实临时 Host，需先在当前 macOS 工作树使用固定 Node 执行 `node scripts/build-host-lock.ts`，生成本地忽略的 `packages/host/dist/native/writer-lock.node`；该前置产物不会随 Git 提交，缺失时不得将测试标为通过。
