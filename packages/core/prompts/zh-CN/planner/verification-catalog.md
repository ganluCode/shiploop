## 受信验证目录

`{{catalog}}`

每个 Task 都要提供一条 `taskVerification`。`checkRefs` 和 `moduleRefs` 只能填写目录中的 ID。

- 复用已确认检查时填写 `"intent": {"kind": "reuse"}`，并提供非空 `checkRefs`。
- 新增定向测试时填写 `"intent": {"kind": "new_test", "targets": ["test/example.test.ts"], "criteria": ["说明要验证的行为"]}`，`checkRefs` 留空。测试文件可以在实现时创建。
- 文档静态核对时填写 `"intent": {"kind": "static_review", "criteria": ["说明要核对的文档内容"]}`，`checkRefs` 留空。执行前仍须审阅并确认适用检查。

不要提供命令或猜测检查 ID。
