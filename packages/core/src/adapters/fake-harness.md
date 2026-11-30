# Fake Harness v2 局部契约夹具

通过 `adapters/testing` 显式装配 `createFakeHarness`。旧 `createFakeRuntime` 保留原行为。
新版仅使用内存文件 Map、批准输入的虚拟可信解析器和现有 FakeRuntime 脚本/门闩；不会 realpath、访问文件系统、继承环境或启动进程。`tool_command` 显式拒绝；`tool` 只模拟关联事件。

`prepare` 使用 Core 的可信准备助手核对输入摘要并保留私有上下文；`start` 只建立句柄，首次 `send` 才执行脚本。跨装配/伪造准备句柄拒绝。初始输入只发送一次，停止和最终结果独立；取消可中断所有门闩。输出按批准的事件数、字节数及内存文件总量限制。

`createHarnessContractScope` 复用 RuntimeExecutionService 的 Harness scope、超时和 Session 校验，不另建控制器。可注入任意 Adapter、能力与批准请求。`checkHarnessContract` 使用真实断言检查重入、输入冲突、单结果以及场景指定的终态/退出码/停止证据；`afterSend` 可协调取消或屏障。超时用调用测试的可控时钟推进，虚拟观察时间也可注入 `now`。

raw Adapter 故意保留 drop/duplicate/reorderAt、独立 endGate/result.gate/stopped.gate 及未知终态、未知停止故障，不去重、不补事件。usage 事件是 synthetic/cumulative 快照，重复观察不相加；结果 usage 缺失保持 null。消费者应通过真实 Core Session 检出故障。门闩控制事件流先结束和结果先到的交错。

受信 Task/Feature 索引位于 `test/index/phases/P09/features/P09-7`，仅登记已存在的局部检查。它们不能证明 Codex/Claude 生产接入、认证、OS 进程停止或恢复；conversation/checkpoint recovery 明确 unsupported。真实资源集成应使用独立夹具。
