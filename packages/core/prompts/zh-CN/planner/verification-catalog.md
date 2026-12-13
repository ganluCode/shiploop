## 受信验证目录

`{{catalog}}`

每个 Task 都必须提供且只提供一条 `taskVerification`，包括文档、契约和交接任务。`checkRefs` 和 `moduleRefs` 只能填写目录中的 ID。

- 复用已确认检查时填写 `"intent": {"kind": "reuse"}`，并提供非空 `checkRefs`。
- 新增定向测试时填写 `"intent": {"kind": "new_test", "targets": ["test/example.test.ts"], "criteria": ["说明要验证的行为"]}`，`checkRefs` 留空。测试文件可以在实现时创建。
- 文档、契约和交接工作优先并入有定向验证的实现任务，或规划实际校验这些约束的定向测试。审阅标准本身不等于可执行检查，不得用空 `checkRefs` 的 `static_review` 代替绑定；只有项目已经为该 Task 明确绑定受信检查时才能使用它。

提交前逐个核对：任务数量与验证条目数量一致；每项都有受信复用检查或可注册的新测试。Core 会在发布前预演注册；失败时按返回的 field（包含 Task ID）、reason 修正完整候选，以新 commandId 重交，不要宣称规划已完成。缺少受信测试运行器时明确报告配置问题。

不要提供命令、猜测检查 ID、借用无关 Feature 的测试或回退全仓测试。不要为了通过检查创建空测试或只检查文件存在。
