# P09-8 F-010 故障矩阵交付

本文件登记测试资产，不签署 Phase。固定依据为受管 `phases/p09/designs/f08-migration.md` 的 F-010（SHA-256 `5b8c08481d0f66763c8f5db168ca4d39ed64034c6421ab1b64e5ba683db07fb2`），requirements 制品 `05d64080-ccf2-4113-8f76-4dc4c1dbd5a3`（SHA-256 `e2dd8b79685a6fe2a81b39309724436066c97b5662915d085e84d1166e45bb50`）。只新增测试夹具、局部检查和选择索引；未改变生产租约、锁、SQLite schema、官方状态或检查政策。

局部入口为 `test/modules/p09/f08/t010.test.ts`。它仅导入纯场景/参数/证据协议和 P09-7 的 Promise 屏障，检查独立选择、非法预算、Node 维度、显式参与/释放、重复参与、屏障超时/销毁及缺失/重复/非法证据拒绝。局部通过不证明真实资源矩阵通过。

| 选择组 | 实际 Phase 入口 | 故障触发与屏障 | 组件及要求核对的事实 | 当前状态 |
| --- | --- | --- | --- | --- |
| timeout | `test/phase/p09/harness-recovery-timeout.test.ts` | parent/child ready 文件且 marker 继续增长；命令 deadline；完成和重复取消竞争 | 真实 supervisor、Core/SQLite、Host、Git；忽略 SIGTERM 的写入者受到受控 SIGKILL；空组、reason、实测耗时、收尾后释放；accepted 不解锁、结算一次及计量保留 | not_run |
| orphan | `test/phase/p09/harness-recovery-orphan.test.ts` | 真实 Runner 强杀或仅终止本次临时 Host；随后 child marker 增长；身份确认拒绝 | 真实 loopback Host、持久 launchId/pid/pgid/startTime、成员清点、SQLite、Git；停止未知保持占用且竞争者失败，错误身份不杀哨兵；可信重探后恢复；未确认身份不放行命令，从未启动与启动未知分开 | not_run |
| lease | `test/phase/p09/harness-recovery-lease.test.ts` | writer 屏障后推进夹具可信时钟超过实际 600000ms 租约；旧事件/结果屏障；必要发布器及清理 finalize 抛错 | 真实 SQLite、Host、进程组、Git；原 owner/version 隔离、续租不恢复写权、竞争者被拒；伪造/旧快照停止 token 拒绝；预算和 Attempt 保留；缺必要证据不释放 | not_run |
| git | `test/phase/p09/harness-recovery-git.test.ts` | 第一 Core holder 进入；受监督第二进程真实 acquire 得到 resource_busy 并发出 waiting 文件；holder release 后第二操作重试 | 真实公共 claim、Git、SQLite 恢复、Host、进程；副作用无重叠、精确 owner 与独立停止证明；发布期间外部修改拒绝释放；独立临时仓库验证未知 owner，原仓库验证 native lock 保留；refs/原文件不被重置；模型等待期间不持锁 | not_run |

`GitPublicMetadataLock.acquire` 当前立即返回 `resource_busy`；其 `waitTimeoutMs` 字段不提供内部排队承诺。场景在真实冲突后等待明确的 holder-released 屏障再重试，检查第二个副作用在 release 前不存在。轮询仅用于等待可观察事实，所有等待有上限，不用固定 sleep 推断写入或竞争已经发生。

真实入口只允许 Phase 受信验收选择。可按上述文件独立运行，也可用 `[case:<id>]` 选择某个故障。Task 不执行这些文件。执行时不安装供应商 CLI、不调用真实模型、不重装或重启正式 Host；Host、发现文件、Git 与 SQLite 均来自夹具临时根。Node 非 macOS 运行时显式失败，不将 skip 计为矩阵通过。

证据由 `test/helpers/harness-recovery/scenarios.ts` 定义，真实资源实现在同目录 `phase-fixture.ts`、`git-phase.ts`、`host-child.ts`、`git-contender.ts` 和 `writer.mjs`。每次执行在系统临时目录创建独立 `shiploop-f010-<scenario>-evidence-*`，初始报告是 `not_run`；核对事实和清理后才写最终状态。`report.json` 关联受测 Git SHA、实际 Node/platform、脚本 Runtime、准备输入摘要、场景、每个事实的文件引用/SHA-256、停止观察及保留根。`state.sqlite` 是关闭前 serialize 的数据库证据；进程身份/成员和 Git/文件事实另存于对应 JSON，不能用一条日志替代数据库事实。聚合器检查引用结构和事实完整性，不宣称仅凭引用格式就验证正文；Phase 收集器须读取文件并复核哈希。

finally 只对捕获完整身份的本夹具进程调用真实 recoverStop；临时 Host 的终止前另核对 pid/startTime。停止未知、输出消费失败或关闭超时保留失败/隔离报告，所有工作根均保留用于诊断，不盲杀、不删除锁、不清空目录、不重置分支。测试故障后保留资源占用与测试结束后停止夹具进程是两个事实：finally 不把后来的停止改写成先前已成功释放。用于预期失败的现场也保留。

P09-7 去重：`test/phase/p09/harness-faults.test.ts` 中 `cancel-complete` 和 `late-generation` 的实际执行函数被复用；其返回的报告路径、SHA-256 和内容纳入本次证据。P09-7 的正常交付/脱敏场景不在本 Task 重新复制。恢复夹具仅增加可选的 beforeClaim 回调，以便临时 Host 在新 Attempt 认领前启动；原调用默认行为不变。故障夹具仅增加报告路径返回值，既有调用仍可忽略它。

原适用基础回归保留于 `scripts/acceptance/p09-8-security-scope.ts` 的 `P09_8_RECOVERY_REGRESSIONS`：

- `test/modules/runtime/p04-7-process-fault-matrix.test.ts`
- `test/modules/runtime/command-process-recovery-reprobe.test.ts`
- `test/modules/runtime/command-process-zombie-recovery.test.ts`
- `test/modules/runtime/p03-6-execution-uncertainty.test.ts`
- `test/modules/execution/control/p04-7-real-process-deadlines.test.ts`
- `test/modules/scheduling/p03-4-work-resources.test.ts`
- `test/modules/workspace/p03-5-git-operation-lock.test.ts`
- `test/modules/workspace/p07-3-f011-git-lock-identity.test.ts`

以上真实资源基础回归本 Task 均为 `not_run`。Phase 根据最终 diff 去重后选择；未追加无关历史 Phase、全仓门禁或付费模型验证。

| macOS Node 维度（沿用 package.json） | timeout | orphan | lease | git | 证据引用 |
| --- | --- | --- | --- | --- | --- |
| `^22.19.0` | not_run | not_run | not_run | not_run | 无；待 Phase 执行生成 |
| `^24.14.1` | not_run | not_run | not_run | not_run | 无；待 Phase 执行生成 |
| `^26.7.0` | not_run | not_run | not_run | not_run | 无；待 Phase 执行生成 |

局部验证命令为 `/Users/ganlu/.nvm/versions/node/v22.19.0/bin/node packages/core/src/adapters/process/scoped-check.ts p09-f08-t010 test/modules/p09/f08/t010.test.ts`。另用继承仓库 tsconfig 的临时 scoped 配置对本次入口及夹具进行 noEmit 检查；未运行全量 typecheck/build、Feature/Phase 集成或全仓测试。
