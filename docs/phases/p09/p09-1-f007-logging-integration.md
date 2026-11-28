# P09-1 F-007 日志 Phase 集成资产

本 Task 交付场景实现和局部契约验证。四组真实跨层场景本轮均 **not_run**；本文和 Task 局部测试不签署 Feature/Phase 验收。

## 入口与执行范围

- Task 局部索引：`test/index/phases/P09/features/P09-1/tasks/F-007.json`。只包含证据判定、故障投影、CLI 生命周期、屏障和加载器的局部检查。
- Phase 必需集成索引：`test/index/phases/P09/features/P09-1/phase-integration.json`。四个测试文件均标为 integration，供后续 Phase 入口接入；不混入 Task/Feature 的 task_union。
- `test/helpers/p09-1/logging-phase-scenarios.ts` 负责实际运行各组。模块导入本身不分配资源。
- 本地历史提交 `81578e8f`、`33bc925e`、`acca72a2` 和原辅助测试全部保留。旧 `p09-context-boundary-phase.test.ts` 只使用合成身份；新 context-overlap 场景从真实 CLI 授权的 Work 获取身份。

Phase 应在干净受测提交上按文件串行执行。依赖须已按锁文件安装，macOS Host 原生写入锁须已准备（`node scripts/build-host-lock.ts`）；源码子进程使用项目既有 loader，并精确映射 Core/Host 日志公共入口到当前源码，不依赖旧 dist 的 JavaScript。完整构建、发行包和其他 Node 版本验收不属于本 Task。

以下命令仅说明后续 Phase 的实际入口，本轮未执行：

```sh
node scripts/run-tests.ts test/modules/diagnostics/p09-logging-normal-query-phase.test.ts
node scripts/run-tests.ts test/modules/diagnostics/p09-logging-fault-isolation-phase.test.ts
node scripts/run-tests.ts test/modules/diagnostics/p09-logging-context-overlap-phase.test.ts
node scripts/run-tests.ts test/modules/diagnostics/p09-logging-restart-persistence-phase.test.ts
```

每组以 `mkdtemp` 创建独立证据目录，可用已存在的 `P09_EVIDENCE_DIR` 指定父目录；默认使用 OS 临时目录。证据目录保留，业务资源在 finally 中关闭并核验。不得用同一目录覆盖旧失败。

## 实际资源与断言

`logging-fixture.ts` 复用 P02 的真实临时 Git、SQLite 只读探针及白名单环境管理，未继承 P03 的历史基线/SHA。真实 CLI 可执行入口在独立 Node 子进程中连接真实 loopback Host，所有业务写入均通过 CLI：注册、确认 Profile、配置检查与 Git 身份、基线制品、导入/审批计划、准备输入、预览和确认执行。

Host 只装配 Fake Runtime 能力目录。脚本读取冻结需求制品，写入 `result.txt`，执行真实受监督 Node 工具进程，生成消息和 synthetic 用量（input=11、output=3，费用 unknown）。生产 Task 验证、受控提交、收尾和 Recorder 保持启用；不预制 passed 数据、不写业务 SQLite、不调用模型。临时项目显式关闭成功工作区自动删除，以便采集 Git；最终仍由夹具清理。

| 分组 | 场景实现与实际判定 | 本轮执行 |
| --- | --- | --- |
| normal-query | debug 开、关、再开各执行真实获准 Work；热切换期间比较 SQLite/Git 与幂等执行回执；CLI 按 Run/Task 分页；核对实际 Task/Run/Attempt/Session、受控 Task commit、文件摘要、工作树、用量和占用；保存 Batch 文本、JSONL、debug 和 Host 运行日志 | not_run |
| fault-isolation | 每个故障使用全新资源；写入、序列化保护、脱敏投影、轮转和关闭排空故障分别与无故障业务结果/提交树/用量/占用比较；独立 required Recorder 发布故障要求阻断成功及 Git 提交 | not_run |
| context-overlap | 两个不同 Task/Run 先在默认容量 1 下完成真实 Work，然后把其获准身份带入真实日志上下文；双 ready/release 屏障证明两个异步上下文同时存在，释放前无 released 记录，释放后逐条核对归属及 CLI 查询 | not_run |
| restart-persistence | 已完成 Work 的同一受管数据根，小阈值真实 writer 写旧格式记录、残缺尾行和新记录，触发轮转；保存关闭前分页结果，真实 Host 退出后重新启动，核对 debug 配置持久化、Run/Task 查询、热切换和 SQLite/Git 不变 | not_run |

context-overlap 只让诊断上下文重叠，不宣称两个 Work 同时执行，不修改生产调度并发策略。屏障有超时和 finally 释放；不以固定 sleep 证明重叠。SQLite 完成状态轮询有截止时间，等待状态与占用实际收尾。

## 故障边界

- write：在测试 Host 子进程内，对真实 operational logger 的 stderr 目标注入一次受控 write callback 错误。目标失败后允许丢弃后续辅助诊断，但独立业务结果、Batch/JSONL/debug 和故障触发事实仍必须核对。
- serialization：向真实安全投影传入含不可信 `toJSON` 的字段，证明保护边界拒绝它；不执行任意 serializer。触发描述符读取才登记故障。
- redaction：Proxy 在投影读取键时抛出预置凭据哨兵异常，必须被日志边界隔离；仅实际触发 trap 才登记。
- rotation：在受管 debug 轮转目标放置受控目录，使生产 writer 在轮转边界失败，读取实际失败计数；移除本次障碍后继续 Work。
- close：排队的实际 debug 写入在 close 排空期间遭遇受控目标故障，检查实际失败计数。它覆盖关闭排空失败，不宣称执行了真实磁盘耗尽。
- recorder-required：只让真实 ArtifactFileStore 第一次 Session event-log 分块发布失败，其余发布和结算保持真实；要求出现实际注入事实、Runtime 停止确认、Task/Run 非成功、没有成功 Git 提交、保留失败工作树及释放已确认停止的占用。辅助日志故障不能放宽强审计门槛。

小阈值及文件故障复用生产 `createExecutionDebug`，先排空 Host writer，再使用并关闭测试 writer，避免两个实例并发写同一文件。原子性与故障注入均限于本次临时根及测试进程，没有产品 CLI/HTTP 故障后门。

## 证据与清理

每个子场景保存 `evidence.json`、`cleanup.json`，组保存 `result.json`：

- 绑定实际 source commit、Node、场景和故障类型；Phase 入口拒绝脏受测树。
- SQLite 只读导出白名单列，记录前后业务状态；Git 采集实际 HEAD、tree、status、提交数量和结果文件摘要，不导出代码正文。
- 保存原始受管诊断文件及 SHA-256、有界 CLI stdout/stderr、退出码/信号，以及真实 Runtime stopped 回执、Host/CLI exit 事件和自有进程树身份核验。
- 四种 prompt/output/code/credential 哨兵不得出现在任何采集日志和 CLI 输出中；权威需求/Session 制品和代码文件本身允许含测试内容，但不作为诊断导出。
- Host ready、Work、IPC、分页和关闭均有预算。CLI 超时先 SIGTERM，再 SIGKILL；不能确认 exit 则抛错。Host/CLI 自有后代进程按 PID+启动身份复核，停止未确认或缺证据则保留资源并报 inconclusive。
- 正常 finally 先采集再关闭，所有退出确认后删除本次业务临时根；删除后再次核对目录消失。证据目录不删除。
- 未开始的子场景保留 not_run；超时/业务不一致为 fail；缺少真实副作用或停止证据为 inconclusive。证据字段齐全只返回 complete，不能据此生成业务通过结论。组报告始终 `phaseAccepted=false`。

## 本轮局部验证

Node 22.19.0。原有证据/屏障测试和新增局部契约测试共 6 文件、18 项已定向验证；新增案例覆盖真实副作用缺失拒绝、Recorder 成功误判拒绝、故障投影、超时与退出分离、未知参与者及清理取消。加载器 RED 保留在 `verifications/F-007/runtime-logs/test-mvo_myua.log`。

局部测试、类型检查的最新日志路径见 Harness `progress.md`。未运行以上四组 Phase 矩阵、全仓门禁、发行构建或真实付费模型。它们需要在提交后的干净身份上独立执行，不能从本 Task 局部通过推导通过。
