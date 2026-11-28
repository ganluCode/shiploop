# F-001 验证范围与 Phase 交接

`t001.test.ts` 是 Task 局部单元入口，使用受控进程、IPC 事件、原生 spawn 调用边界和 Core confirm 屏障。它验证真实适配器的 ready → OS identity → confirm → release 顺序、输入副本、后端静态注册、启动失败归一化及失败时零后端调用。默认和显式 `native` 使用同一监督链，后端标识仅存在于可信适配器选项和私有 release 消息中。

以下场景属于受管设计 F-007/F-008 的 Phase 必需集成，本 Task 状态均为 `not_run`；本文件登记交接要求，不代表未来场景代码已经存在或集成已经通过。

| 归属 | 必需场景 | 既有参考 |
| --- | --- | --- |
| F-007 | 真实确认屏障前无命令副作用；确认拒绝、错误回执、确认期间 Abort、Host 强杀及进程组清理 | `test/modules/runtime/supervised-command-process.test.ts`、`test/helpers/command-process-host-loss.ts` |
| F-007 | 双后端正常/错误、输出与背压、父子孙停止、SIGTERM 无响应、冻结监督者与 uncertain | `test/modules/runtime/supervised-process-stopping.test.ts`、`test/helpers/process-matrix.ts` |
| F-008 | 真实 SQLite 身份提交前禁止执行；Host 消失或重启后的持久身份恢复、占用保留与 fencing | `test/helpers/process-recovery-matrix.ts`、`test/modules/onboarding/baseline-host-recovery.test.ts` |
| F-008 | 真实临时 Host/Git/SQLite 的授权失败、环境隔离、脱敏制品和工作区保留 | `test/modules/onboarding/baseline-execution.test.ts` |

保留原适用回归及 Node 22/24/26 Phase/CI 矩阵要求。真实 Host 场景必须使用临时 dataRoot；不得重装、停止或重启正式 Host。现有 Port、持久身份和停止核验协议继续适用，Task 单元测试通过不能代替上述真实资源证据。
