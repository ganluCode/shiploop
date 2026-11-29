# Harness 受监督本地进程接入

`shiploop-core/assembly` 导出 `createProcessBackedHarness`、`createHarnessProcessLauncher` 及其类型。模块只适配既有 `CommandProcessPort`，没有 spawn、kill、SQLite、工作区清理或第二套 supervisor。

`createProcessBackedHarness` 是可信原生协议适配器的注册入口：复用 `createWorkspaceBoundHarness` 的准备、冻结环境、固定 cwd 和启动/工具复核。`connect` 属于可信 Adapter 代码，负责供应商协议解码、初始 send、Runtime 结果映射和有界事件通道；它取得的 launcher 只允许当前准备上下文，并记住第一次启动（含失败），不会重试。供应商 CLI 协议继续由 P09-9/P09-10 实现。本模块没有注册新的生产供应商路由。

可信组合根提供：

- `process`：现有 CommandProcessPort、绝对 argv、预期可执行文件身份及检查器、Core 持久身份确认回调。只有确认成功且启动复核仍有效，端口才能放行实际 argv。
- `deadline(prepared)`：P09-7 控制器所持的绝对会话 deadline，须包含准备耗时，不能在 send 时重置。启动传入完全相同的 deadline；命令预算不得超过冻结 toolTimeoutMs（未指定时使用会话上限），输出不得超过冻结 maxOutputBytes。
- `resources`：同一执行的可信资源快照和现有 WorkResourceStopVerifier。独立 MCP/工具组经已有受信 managed-process 登记投影到快照，不能由 Runner 提交自述停止证明。
- `connect`：通过 launcher 启动和消费输出，不直接启动另一个进程监督器。普通工具继承受控进程组；独立组必须走上述登记及核验路径。协议的 Runtime result 必须结合 process.result 与 outputDone 的故障，不能在输出失败后报成功。

进程请求使用冻结 cwd、显式环境和固定 65,536 字节输入上限。命令 timeout 取命令预算与剩余会话时间的较小值；会话和工具超时继续由 P09-7 `controlHarness` 管理。确认回调前后复核 deadline、取消与工作区授权。端口既有输出总量、65,536 字节队列、进程组身份核验和停止升级上限保持不变。

输出泵与 result 同时观察，单次只等待一个输出回调，不另建输出队列；回调等待最多为剩余会话时间与 `HARNESS_CONTROL_WAIT_MS` 的较小值。异常、关闭、溢出统一请求既有 cancel/stop；iterator.return 也有观察上限。无法强制终结第三方未完成 Promise，但不会继续拉取并积累后续输出。`outputDone` 的本地消费原因与原始 process.result 分别保留。

cancel accepted、process.result、stopped 含义独立。重复 cancel/close/stop 共享 Promise；停止观察使用 P09-7 固定控制等待窗口，不放宽端口内部停止预算。注册层将进程组确认与绑定同一 invocation/owner/executionVersion/持久进程身份的 Core 停止验证器证据结合，拒绝外来或未知快照；PID 复用、探测失败和工具组未知保持 confirmed=false。这里不释放资源、不删除工作区，Core 继续管理隔离与恢复。

局部入口：`test/modules/p09/f08/t005.test.ts`。使用 CommandProcessPort 替身、可控时钟、真实注册入口和现有停止决策/验证器；不创建真实进程、Host、Git 或 SQLite。

保留 F-005 设计中的 Phase 回归范围：`test/modules/runtime/supervised-command-process.test.ts`、`test/modules/runtime/supervised-process-stopping.test.ts`、`test/modules/runtime/probe-process-evidence.test.ts` 及 `test/helpers/command-process-host-loss.ts`。真实父子进程、孤儿、Host 丢失、OS 身份与恢复重探由 F-010/Phase 检查，当前均为 `not_run`；Node 24/26 和生产原生 CLI 能力亦为 `not_run`。本变更没有修改公共进程基础实现及其冻结预算。

F-008 修正：Core 的 stopped 从实际监督进程停止和完整资源 verifier 组合产生，不以协议 stopped 的正向结果为前置条件，避免协议等待 Core 时循环。协议 completed 还必须等待停止已核实及输出完整；未知停止或输出失败不得成功收尾。连接失败后已启动的监督进程经既有 stop 路径请求停止，不推断资源可释放。
