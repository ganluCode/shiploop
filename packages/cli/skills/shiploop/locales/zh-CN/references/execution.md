# 执行、幂等和停止

## Git 命名

Core 创建 Feature 时冻结 `branchName`，例如 `feat/p01/f02-project-storage`；
前缀来自稳定 Phase/Feature 编码，后缀来自创建时标题的 ASCII kebab-case，无英文单词时为 `feature`。
`feature get/list --json` 可查看；改标题、修订计划或移动 Phase 不改分支名。
新 Task 提交为 `T001: 任务标题`，使用持久 Task 编号，由 Core 验收后提交，模型不要自行 commit/push。
旧工作区保留原分支，历史提交和已持久化提交意图不改写。分支名不代表 DAG 依赖代码已经集成。

## Task 开发语言

规划候选或正式计划中的每个 Task 使用 `languages` 字符串数组声明实际开发语言：
单语言如 `["typescript"]`，多语言如 `["typescript", "sql"]`。不要用 React、Electron
等框架名称代替语言；非代码任务或证据不足时使用 `[]`。

省略兼容为空数组；最多 16 项，每项 1～64 字符，自动 trim、转小写、去重并排序。
非空语言属于业务执行依据，参与计划摘要、执行快照和 Prompt；修改时走正式计划修订，
不能通过标签编辑或直接改 SQLite 绕过批准。已有任务不会自动猜测补填。

## 预览和启动

生产 Host 在 preview/resume 中自动执行离线预检，一次返回 Profile、局部检查、
提交身份、主备模型注册、主模型认证存在性、工具、制品和选定 Skills 的问题。
`execution_preflight` 包含 `stage/reason/featureId/taskId`；resume 的 `preflight_failed`
在错误 details.blockers 中保留同一清单。不要通过新建 Run 或直接改 SQLite 绕过。
预检不启动命令、刷新凭据或请求模型；本机凭据存在不证明在线可用。
`budget_usage_unconfirmed` 表示资源用量未知，不代表额度已经耗尽，也不能当作用量为零。
检查政策按本 Feature 的实际检查范围绑定；旧批准通过不可变旧政策证据兼容，历史不改写。

```bash
shiploop execution preview --project "$PROJECT_ID" --feature "$FEATURE_ID" --input execution-budget.json --data-root "$DATA_ROOT" --json
shiploop execution start "$FEATURE_ID" \
  --project "$PROJECT_ID" \
  --input execution-budget.json \
  --preview-digest "$PREVIEW_DIGEST" \
  --confirm \
  --command-id "$COMMAND_ID" \
  --data-root "$DATA_ROOT" --json
```

## 幂等

预览顶层 `status=ready` 或 `authorization_ready` 均可提交执行授权。
`authorization_ready` 中的 `integration_not_ready` 是延后准备项：调度器在授权后按 DAG
核验前置交付、准备集成基线，再启动依赖 Feature；不要仅因 `blocked` 数组有该项就判定不能启动。
无前置依赖的 Feature，其交付 `integrationId=null` 正常，不代表尚未交付或需要先手工合并。
顶层 `status=blocked` 才需要先解决硬阻塞；预览成功仍不等于已经授权或已经运行。

- 相同 commandId、相同参数：返回原回执，不重复创建 Run。
- 相同 commandId、不同参数：`conflict/idempotency_key_reuse`。
- 不同 commandId、同 Feature 已运行：`conflict/execution_in_progress`。
- 网络超时先查询：`shiploop receipt get "$COMMAND_ID" ...`。

## 控制

```bash
shiploop execution pause --project "$PROJECT_ID" --run "$RUN_ID" --revision "$RUN_REVISION" --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
shiploop execution cancel --project "$PROJECT_ID" --run "$RUN_ID" --revision "$RUN_REVISION" --confirm --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
shiploop execution recovery --project "$PROJECT_ID" --run "$RUN_ID" --data-root "$DATA_ROOT" --json
```

不要使用 PID、锁文件或删除 Session 文件来停止或恢复执行。
# Phase 连续执行与验收范围

一次 preview/start 可以选择整个 Phase；maxConcurrentWorks=1 时按 DAG 串行推进。
Task 通过局部检查后自动提交；Feature 全部 Task 通过后自动执行本 Feature 检查，
失败按 featureAutoFix.maxRepairs 自动修复，通过后交付并按 auto_push 推送。
没有显式人工阻塞/待审批事项时，正常收尾和 retry-final 都不新增最终人审。
Phase 最终验收和放行仍单独进行。预算和截止时间会实际阻止执行，不能承诺无限运行。

多 Feature 项目使用 policies.verification.featureChecksByFeature：键为 Feature ID，
值为已定义的局部检查 checkKey 数组；配置此映射后缺失 Feature 不回退全局检查。
Task 检查用 requirementRefs 绑定正式 Task ID；module 级 Feature 专用检查不在 Task 执行。
配置变更后，对未执行且检查政策已过期的计划重新批准，再预览整个 Phase。
预览报告 verification_policy 时先补齐检查，不要启动模型碰运气。
