# P09-7 故障场景登记与影响说明

F-011 / `26114385-f411-5e0d-b120-6583982a6d56`。
固定来源：受管 `phases/p09/designs/f07-migration.md` 的 F-011；requirements SHA-256
`c842523fd3ed52316a1a0f822c1843f72a38556097a7a1d574f8c27ed8157216`。
本文为新增的 Feature 内场景索引；工作区此前没有同名副本。没有修改受管文档或 Phase 共享门禁。

Task 入口为 `test/modules/p09/f07/t011.test.ts`，只检查场景参数、命名屏障、预算/fencing/隔离和清理证据辅助器。
Phase 入口为 `test/phase/p09/harness-faults.test.ts`，经实际 `stopping-fixture` → `openBindingFixture` 授权链、
Harness v2 注册项、显式 v1 桥接、ExecutionService、Recorder、SQLite 和 CommandProcessPort 执行。
该入口的 Phase 索引登记为 `test/index/phases/P09/features/P09-7/f011-phase-integration.json`；本轮未执行。
临时 Host 使用相同 fixture 的临时 `dataRoot`，loopback HostClient 查询持久 Session。
所有场景均离线；真实模型、Codex/Claude 生产路由和正式 Host 不在本次范围内。

## 可选择索引

以下均为 Phase 必需集成，本 Task **未执行**，状态统一为 `not_run`。
每项均参与 Harness、ExecutionService、Recorder、真实 SQLite、受监督父子进程和临时 Git；
`fencing` 与 `unknown-stop` 组还在独立停止旧写入者之后启动临时 Host，走既有启动恢复并查询证据。

| 组 / case ID | 触发屏障或故障 | 必须成功的事实 | 必须拒绝的事实 | 状态 |
| --- | --- | --- | --- | --- |
| delivery / duplicate-start-send | prepare/start 已进入后重叠同 invocation 的 start；首次 send 中再重叠 send | 一个真实进程组、一次 stdin prompt hash、一个文件投递记录、一次预算预占、一个 Session 和结算引用 | 二次启动、二次文件副作用、二次预算/用量 | not_run |
| delivery / cancel-complete | `cancel` 与 `complete` 在同一命名屏障释放 | 只有一个有效结算，已知用量保留 | 结果覆盖、重复输入、重复记账 | not_run |
| fencing / late-generation | 暂扣旧事件和结果，既有 startup store 提交 fencing 后释放 | executionVersion 已增加，旧通知拒绝；Attempt/Task、Session、资源与累计预算不变 | 旧代次覆盖状态、释放隔离 | not_run |
| fencing / host-restart | 独立停止旧进程后，关闭并重新打开两次临时 Host/Client | 新注册项无旧进程内缓存，SQLite 预算和 prompt 投递数保持不变 | 重发 prompt、重新启动、预算清零 | not_run |
| unknown-stop / result-first | 子进程写入后先发布 completed 结果 | 工具仍写入、持久租约隔离、后继认领被拒绝 | completed 被解释为停止或 Task passed | not_run |
| unknown-stop / nonzero-exit | 子进程写入屏障后父进程真实 exit(7) | 父进程消失、子进程仍写入，失败/部分记录保留；最终监督结果复核 exitCode | 成功文本覆盖非零退出、提前释放 | not_run |
| unknown-stop / timeout | 真实 CommandProcess 超时，Runtime 侧停止证据不可取得 | timed_out 事实及部分用量保留，缺证据仍隔离 | 超时自动退款、模拟取消当清理证明 | not_run |
| unknown-stop / runner-crash | 父进程真实 SIGKILL，受监督子进程继续写入 | OS 清点确认父退出，子仍写入；最终监督结果复核信号 | Runner exit 等同整组停止 | not_run |
| unknown-stop / control-loss | 本次脚本 Runner 关闭实际 loopback 控制连接及 stdout/stderr，控制回执丢失 | 控制失联与活跃工具均被记录，保持未知停止与隔离 | 连接关闭等同工具停止 | not_run |

Phase 入口可按组或 `[case:...]` 选择。以下命令仅登记给 Core 的显式 Phase 执行，未在本 Task 中运行：

```sh
node node_modules/vitest/vitest.mjs run test/phase/p09/harness-faults.test.ts --configLoader native -t 'delivery'
node node_modules/vitest/vitest.mjs run test/phase/p09/harness-faults.test.ts --configLoader native -t 'fencing'
node node_modules/vitest/vitest.mjs run test/phase/p09/harness-faults.test.ts --configLoader native -t 'unknown-stop'
```

需要项目支持区间内的 Node 和 macOS 进程监督。Node 22/24/26 的真实组合实测均为 `not_run`；
Task 局部通过不替代这些组合、Feature 门禁、Phase 验收或负责人确认。

## 证据、恢复和清理

`test/helpers/harness-faults/scenarios.ts` 是纯场景与断言辅助器；导入时不开数据库、不启动 Host 或进程。
`phase-fixture.ts` 装配真实入口；`writer.mjs` 是本次离线受监督父子 Runner。
它接收已核验 prompt 正文，只把 SHA-256 和投递次数写入 fixture 工作区的 `.harness-fault/`；
脚本化 Runtime 事件和 synthetic 用量明确为测试数据，不代表供应商 SDK 的行为或安全隔离认证。

每次 Phase 执行先在系统临时目录创建 `shiploop-harness-<case>-evidence-*`，初始报告为 `not_run`。
实际执行记录 Node/platform、受测 HEAD SHA、场景参数、进程 launch identity、SQLite 预算/代次/租约、
Runtime 结算/部分记录、prompt hash、Git HEAD/refs/index/已跟踪差异和文件写入证据。
数据库在关闭前用 SQLite serialize 保存并记录 SHA-256；结果和记录制品保留在失败现场。
Host 查询来自实际 loopback 连接，不以注入对象代替查询结果。

每项的 finally 都先保留数据库与部分事实，再取消本次拥有的进程，使用真实 `recoverStop` 和新 OS 进程清点，
确认本次进程组消失并比较两次子进程写入尺寸。随后关闭执行服务、连接、Host 和数据库；
某项失败仍尝试其余 closer。模拟 cancel accepted、SDK idle、单一 PID 缺席和稳定文件尺寸均不能独立充当清理证据。
只有场景断言和独立清理均通过才写 `passed`；失败写 `failed`，清理缺证据写 `unknown`，
并保留完整临时根和 evidence 目录供 Core 核对。没有清空预算、删除租约、reset Task 或重发初始 prompt 的恢复捷径。

旧写入者未停止时，只检查隔离和后继拒绝。独立核验进程停止之后，才让新 Host 的既有持久启动恢复处理旧状态。
该恢复可以继续保留隔离及人工处理缺口，场景不强制自动释放资源或创建新 Attempt。

## 保留的适用回归

本次仅增加测试场景、fixture 和索引，没有修改生产预算、fencing、锁、迁移、监督或恢复算法。
以下原始适用回归范围继续保留，由 Core 按 Feature/Phase 的层级和实际影响选择，本 Task 未执行这些历史文件：

- `test/modules/runtime/p04-1-pi-stopping.test.ts`：SDK abort、Runner exit、控制回执与独立资源停止。
- `test/modules/runtime/p04-1-pi-composition.test.ts`：真实 Pi Runner、Host Session 查询和旧代次结算。
- `test/modules/runtime/p03-6-execution-uncertainty.test.ts`：持久未知停止、关闭及隔离。
- `test/modules/recovery/p07-1-f004-sqlite-fencing.test.ts`：恢复身份 CAS 与旧观察拒绝。
- `test/modules/execution/budget/p03-3-runtime-start-reservation.test.ts`：累计预算、幂等预占和数据库重开。
- `test/modules/runtime/supervised-process-stopping.test.ts`：真实父子进程、停止升级和身份核验。

复用的授权/停止基础为 `test/helpers/p03-6/input-binding-fixture.ts`、
`test/helpers/p03-6/stopping-fixture.ts`，OS 清点和有界条件等待复用 `test/helpers/process-matrix.ts`。
原 Pi 兼容 fixture `test/helpers/pi-composition-runner-child.ts` 的回归仍由原 Pi 集成测试选择，
本次新增脚本只服务于故障屏障和可持续写入的父子进程，不替代 Pi 原生链路回归。
