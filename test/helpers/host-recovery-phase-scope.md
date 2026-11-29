# F-008 Phase 场景交接

Task 入口为 `test/modules/p09/f05/t008.test.ts`。它只检查 Port 接线、场景登记、证据分类和证据 JSON 脱敏，不启动 Host、Git、SQLite 或工作负载进程。

真实资源入口为 `test/modules/runtime/p09-execa-host-recovery.test.ts`；机器可读取范围为 `process-recovery-matrix.ts` 导出的 `hostRecoveryScenarios`、`hostRecoveryRegressions`。以下每项均为 P09 Phase 必需集成，分别执行 `execa`、`native`，当前全部为 **not_run**。本文件记录交接范围，不改变官方验收状态。

| 场景 ID | 核验事实 | 本次状态 |
| --- | --- | --- |
| `normal` | 获准基线的实际退出码、release 前持久身份、停止后占用释放、正式脱敏输出、时间摘要、真实 worktree 与 commit | not_run |
| `restart` | SQLite 身份与持续写入屏障之后 SIGKILL 自有 Host；新 Host/连接核验旧组缺席、Attempt 中断、未提交文件保留、零自动重放 | not_run |
| `identity-mismatch` | 在真实 OS probe 的身份行注入不匹配，零恢复信号、保留租约、拒绝重叠启动；恢复真实 probe 后停止，迟到结果被 fencing 拒绝 | not_run |
| `census-failure` | 注入进程清点不可用，不能当作空组；记录 probe 调用与信号计数、持续写入、租约、重叠启动拒绝及后续真实收尾 | not_run |
| `unauthorized` | 受限主体通过既有预检拒绝，未放行命令、哨兵不存在 | not_run |
| `cwd` | 越界 cwd 通过既有预检拒绝，未放行命令、哨兵不存在 | not_run |
| `environment` | 未获准环境引用通过既有预检拒绝，未放行命令、哨兵不存在 | not_run |
| `redaction` | 读取正式输出制品与 evidence report，核对已知敏感标记被隐藏，实际检查退出码仍可核验 | not_run |
| `truncation` | 真实超限输出的 report 有不完整标记、检查不能通过，保留真实终止原因与脱敏诊断 | not_run |

正常基线不创建 work Attempt，证据明确记录 `attemptId: null` 和真实 `operationId`；重启场景记录实际工作 Attempt、owner、Host instance 和 executionVersion。Host/Core 的可信后端选项与脚本 Runtime 的工具 Port 同时选择后端，无模型调用、无真实凭据。`process-recovery-matrix.ts` 的第三个可选参数允许 `{ backend, processes }`，恢复、工作区检查与 Git driver 共用注入 Port；历史调用的默认后端保持 `native`。

场景证据写入独立临时目录 `shiploop-p09-<scenario>-<backend>-evidence-*/manifest.json`，包含 Node、平台、受测源码 commit、临时仓库 commit、Host/Attempt 身份、SQLite 前后表快照、Git 状态、进程身份、真实结果和清理分类。先按字段脱敏，再序列化 JSON，避免 header 脱敏破坏 JSON 分隔符。基线的中间占用快照额外记录在 `identityCommit` 和 `beforeRelease`。

只有所需事实齐全且本次受控组确认停止时才可删除临时资源。失败、未知或证据缺项均保留根目录；最终清理由新建真实 Port 根据已验证身份执行，不使用故障 probe 猜杀。正式 dataRoot、正式 SQLite 和正式 Host 不在此范围。

保持下列原适用回归，由 Core 在 Phase 门禁中选择和记录，不纳入本 Task 的局部检查：

- `test/modules/onboarding/baseline-host-faults.test.ts`
- `test/modules/onboarding/baseline-host-recovery.test.ts`
- `test/modules/onboarding/baseline-execution.test.ts`
- `test/modules/runtime/p04-8-recovery-recording-fault-matrix.test.ts`
- `test/modules/recovery/p03-9-f016-host-kill-recovery.test.ts`

Node 22.19.0 / 24.14.1 / 26.7.0 的 Phase/CI 运行结果继续逐版本、逐后端记录；未执行不得由本 Task 的单元测试或类型检查推导为通过。没有扩大为 P01–P08 全部历史验收，也不替代另需授权的在线 Harness 验收。
