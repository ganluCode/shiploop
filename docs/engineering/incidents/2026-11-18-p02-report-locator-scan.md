# P02 联合验收：报告查询阻塞 Host

## 证据与原因

真实 Electron 可连接 Host、打开 Phase 和 Feature，但 Task DAG 查询超时。
独立调用公开 `getFeatureReport` 同样在 10 秒后超时；期间 `host.status` 超时，
Host CPU 达到 100%。只读进程采样显示时间消耗在 SQLite Statement.all。

Feature Report 对每个 Attempt/Session 以 `substr(storage_locator, ...)` 扫描项目
制品表；Work Session 详情重复同类扫描。历史制品规模使同步查询阻塞整个 Host。

## 修复

- 迁移 82 添加 `(project_id, storage_locator, id)` 索引。
- 使用精确目录前缀的 BINARY 范围及 UNION ALL；保留父归属、证据及完整历史。
- 报告遗漏新 DAG 投影，导致公共客户端二次交付校验失败；报告传递同一快照 DAG，
  继续严格校验所有嵌套字段。
- 报告总数包含 Planner Attempt，而 Task 分组只含编码，F12 实际 16 次 Attempt
  只展示 15 次。新增独立 planningAttempts 历史并共同校验计数、归属与证据，不删历史。
- 升级停止核验把 11 月 14 日记录的组长 PID/PGID 34166 与 11 月 18 日新进程混同。
  新组长相同 PID/PGID 且启动时间更晚可证明旧组已消失；未知或旧组仍拒绝。
- 纯 CREATE INDEX 迁移保留停止核验和已验证 SQLite 回滚快照，不复制无关制品正文。
  混合 DDL、唯一索引或需关闭外键的迁移仍执行原完整制品备份流程。

## 验证

- 报告、索引/Schema、录制查询：98 tests passed。
- 升级、真实 Host 升级：37 tests passed。
- 报告公共 HTTP/客户端及历史：15 tests passed；此前公共协议 4 tests failed。
- 正式 Host 重启后真实 Electron/Host 联合验收通过；包括 Feature/Task DAG、执行详情、
  窗口隔离、导航恢复、两语言三主题两尺寸以及真实 Monaco TypeScript Worker。
- 未修改生产 SQLite、运行历史、锁文件或审批记录。

## 显式取消后的重新授权

排错时取消 F13 最后一个 Task 后，旧规则将 cancelled 排除于所有待执行工作，
导致正式新授权无法继续。execution.preview 现在将取消项列为候选，仍保持只读；
只有 execution.start 经过审批、输入、基线、占用与预算校验后，才在同一事务
将选中的 cancelled 编码 Task 改回 pending。passed/skipped、历史 Attempt 和累计
用量均不变；不改变运行中取消或自动调度语义。启动/预览/DAG 授权 64 tests passed。

## 已取消 Run 的调度资源结算

F13 原 Run 的正式停止回执为 confirmed、Session stopped、工作租约为空，
但录制保留 `recording_failed:aborted`。启动恢复错误地要求完整录制，导致已经
停止的调度 Claim、worktree/feature-code 租约一直隔离，新授权无法执行。

恢复现在允许同 Batch/Run/Feature 的正式 stopped/stopConfirmed/evidence 回执
作为独立停止依据；仍要求相同 writer、有效 claim 链、保留工作区、零活动
Attempt/工作租约、零在途 Git/工作区操作。录制缺口和所有历史保留。
正常取消结算也在同一事务释放已确认安全的调度租约，不再依赖重启。
完整恢复回归 56 tests passed；取消/停止边界 18 tests passed。

资源查询此前把 integration/finalization 的独立 owner 当作损坏的调度 Claim。
现在保留 owner 与隔离事实，不可证明的 Feature/Batch/Run/Claim 四元组全为 null；
公共线协议拒绝只填一部分的伪造归属。查询不执行任何释放；3 tests passed。

## Batch 组合验证遗漏依赖准备

F13 的 3 个 Task 已正式通过、提交并交付，Batch 合并成功；组合检查在新 detached
目录找不到 `node_modules/vitest/vitest.mjs`。普通 DAG 集成已有安装依赖准备，
Batch 收尾漏接同一流程。现于独立验证前复用 manifest/lock 精确匹配的安装树，
保留授权复核、独立副本和停止确认，不更改源码或放宽检查。
依赖准备、叶子收尾及真实 Git 垂直回归 13 tests passed；正式新候选另行核对。

显式重验还复现了候选唯一键冲突：候选身份仅包含冻结输入，未区分新的命令意图。
现由 commandId 区分候选；同命令仍先读原候选重放。Batch 的集成执行计划额外绑定
Core 生成的 finalizationCandidateId，以隔离新 Git operation/工作区，保留旧失败现场。
普通 DAG 历史身份不变；未放宽活动执行、授权、停止确认或资源租约检查。
两项新增回归先分别复现唯一键错误和缺失的操作身份；修复后 33 tests passed。

## P03 检查注册表容量

P03 的 58 个 Task、7 个 Feature 集合和 1 个组合检查加入后，项目检查共 172 项。
配置保存被项目注册表的固定 128 项上限拒绝，与单次执行实际选择数量无关。
已取消项目 checkDefinitions 注册表的数量上限，仍逐项校验唯一身份、参数、作用域和引用；
配置文件/请求的大小边界与单次执行检查选择约束保留，不删除历史定义或证据腾名额。
172 项合法注册表及后部重复项回归先复现再修复；相关配置、批准摘要和局部检查 18 tests passed。

完整配置约 77 KiB，继而复现应用消息固定 64 KiB 上限。现仅 settings 创建/更新的
已声明 Content-Length 请求、配置查询及对应回执使用 1 MiB 文档加有界信封预算；
客户端提交、超时回执查询和普通回执/结果读取同步接线。普通命令、查询与未知长度
chunked 请求保留原限额，仍及时拒绝超限输入。真实临时 Core/HTTP/HostClient 的
大配置提交/查询/回执测试先复现 413 再通过；包含旧大小边界、认证和幂等的 80 tests passed。
