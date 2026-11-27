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

已停止的 Task 因非代码验收故障暂停并隔离时，正式 `execution resume --run` 会只核对该 Run 的进程缺席、资源/工作区归属、录制和验收证据；无需为创建恢复观察而重启 Host。代码变化要求重新验收，旧失败与累计预算保留。活动进程、停止未知或所有权漂移仍拒绝；不会扫描或中断其他并发 Feature。多 Feature 的暂停 Batch 按 Run 分别恢复，不重复 execution start。

Host graceful 关闭导致的历史 cancelled Attempt，仅在已验证结算明确为 `service_close`、Run 为 user_pause、停止已确认、Task 与资源归属仍一致时允许新 Session 重试；录制中断保留为历史缺口，不续接不完整记录。人工 user_cancelled 不适用。启动恢复较慢时可显式使用 `host start --start-timeout-ms 300000`，默认仍为15000毫秒。
# Phase 连续执行与验收范围

一次 preview/start 可以选择整个 Phase；maxConcurrentWorks=1 时按 DAG 串行推进。
Task 通过局部检查后自动提交；Feature 全部 Task 通过后自动执行本 Feature 检查，
失败按 featureAutoFix.maxRepairs 自动修复，通过后交付并按 auto_push 推送。
没有显式人工阻塞/待审批事项时，正常收尾和 retry-final 都不新增最终人审。
Phase 最终验收和放行仍单独进行。预算和截止时间会实际阻止执行，不能承诺无限运行。

多 Feature 项目使用 policies.verification.featureChecksByFeature：键为 Feature ID，
值为已定义的局部检查 checkKey 数组；配置此映射后缺失 Feature 不回退全局检查。
Task 检查用 requirementRefs 绑定正式 Task ID；module 级 Feature 专用检查不在 Task 执行。
Planner 候选批准后，从回执的 `taskIdMapping` 取正式 Task ID。使用
`policies.verification.taskChecksByFeature.<Feature ID>.<Task ID>` 登记已确认检查 ID 数组。
配置该 Feature 后，未绑定的 Task 会在预览阶段被阻塞。Feature 验收包含本 Feature
绑定的 Task 检查及显式 Feature 检查。新增测试文件可以在编码时创建。
先通过 `config get` 读取当前配置和 revision，保留其他字段，再用 `config update --revision <n>` 更新。
配置变更后，对未执行且检查政策已过期的计划重新批准，再预览整个 Phase。
预览报告 verification_policy 时先补齐检查，不要启动模型碰运气。

## Feature 并发与末尾汇总

并发上限在项目 `shiploop.yaml` 的 `policies.executionLimits.maxConcurrentWorks`，支持 1～16。
修改时保留 `executionLimits` 中已有超时等字段，经 config update/watch 同步后重新 preview。
预算文件可写 `concurrency: {maxConcurrentWorks: 3}` 作为核对值；它必须匹配项目有效配置，不能代替配置更新。
相同 commandId 重放使用原回执，不因后续配置变化重新执行。

每个 Feature 使用独立 worktree，Task 在所属 Feature 内串行；实际并发取决于 DAG 和资源互斥。
基线准备使用前置交付的固定 SHA；仓库公共 Git 元数据写入排队，不能通过删除锁或超时抢占来提速。

成功 Batch 自动汇总其获准成员及已交付上游，合并该范围内的叶子；支持单叶子收尾。
后加的草稿 Feature 不阻止旧 Batch 汇总，也不会因此获准执行。整个 Phase 的最终审批仍要求候选覆盖当前完整 Phase DAG 的叶子。
Host 在 Feature 收尾后唤醒扫描，并保留后台补扫，自动合并并验证候选，不创建编码 Run，不自动批准 Phase、不合并或推送 main。
多个叶子分别属于不同 Batch 时，不适用这个最终 Phase 汇总入口；其共同上游可以在先前 Batch 交付，仍须核验全部固定 SHA 和祖先覆盖。
候选状态 ready_for_phase_approval 只证明该候选合并及检查通过；不等于新增 Feature 后的整个 Phase 已可批准。
已排队下游的依赖集成仍由 DAG 服务在编码前自动处理；手工修复分支不会被自动采用为基线。
`execution batch-delivery <batchId> --project <id> --json` 的 finalization 展示候选 ID、revision、状态、失败原因及修复授权 ID。
`execution finalize <batchId> --project <id> --phase <phaseId> --revision <int> --confirm`
是显式收尾入口；同 commandId 重放不会再次执行 Git。

必须在 `policies.verification.phaseChecksByPhase.<phaseId>` 绑定组合检查 checkKey。
检查定义须 required=true 且 scope 非 project；组合范围是叶子 Feature 局部检查与该清单的并集，绝不回退全仓。
应核对实际 Main/Client/IPC 装配、迁移注册和跨模块契约，避免“模块已实现、应用未接入”。
真实代码冲突、未知进程停止或中断候选保留现场；`reconciliation_required` 不等于允许重新 merge。

## Batch 合并后组合检查失败

先执行 `execution batch-delivery <batchId> --project <id> --json`。
`finalization.reverifyAvailable=true` 表示已合并且检查失败，可使用查询给出的
`candidateId`、`candidateRevision`、`integrationCommitSha`、`verificationScope` 请求复验：

```bash
shiploop execution finalize "$BATCH_ID" --project "$PROJECT_ID" --phase "$PHASE_ID" \
  --revision "$BATCH_REVISION" --reverify-candidate "$CANDIDATE_ID" \
  --candidate-revision "$CANDIDATE_REVISION" --candidate-commit "$TESTED_COMMIT_SHA" \
  --confirm --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
```

SHA 必须完整；可测试原合并提交，或干净工作区中直接继承它的单一修复提交。
Core 重核候选/Batch CAS、Git 操作、来源、固定叶子、检查范围和停止证据，重新获取资源后只运行组合检查。
保留原失败候选与操作，以新候选记录复验；同 commandId 重放不会再次检查。
不重新 merge、不重跑已交付 Feature、不调用模型。通过后仍需 `phase delivery-approve`。
此入口不处理 merge_conflict、未知停止或任意来源提交，不能和 `--repair-authorization` 同用。
缺依赖时只复用与 manifest、锁文件及安装记录匹配的完整 npm/pnpm 依赖树；未找到可信来源时返回具体包名和检查键，不自动联网安装。

## Batch 冲突修复授权

只有持久化的真实 merge_conflict/integration_conflict 候选可授权。
先查询 finalization，再准备 JSON：phaseId、batchId、candidateId、expectedCandidateRevision、
writablePaths（逐个冲突文件）、budget（remainingAttempts≤3、remainingTokens、remainingRuntimeMs、deadlineUtcMs，均为整数）。
可选 strategy 使用 runtime/provider/model，省略取当前 high；不得传密钥、目录通配符、Git 元数据路径或 SQLite 文件。

```bash
shiploop execution repair-authorize "$BATCH_ID" --project "$PROJECT_ID" \
  --revision "$BATCH_REVISION" --input batch-repair-grant.json --confirm \
  --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
```

授权绑定当前候选、固定交付输入、真实冲突路径、停止证据与策略；保留原失败和预算累计。
回执 authorized/runtimeExecuted=false 仅表示授权已记录，绝不能报告修复、提交或组合验证已完成。
授权本身不启动 GitAgent。确认执行时使用新的 commandId：

```bash
shiploop execution finalize "$BATCH_ID" --project "$PROJECT_ID" --phase "$PHASE_ID" \
  --revision "$BATCH_REVISION" --repair-authorization "$AUTHORIZATION_ID" --confirm \
  --command-id "$REPAIR_COMMAND_ID" --data-root "$DATA_ROOT" --json
```

每个授权只启动一次受控 GitAgent（缺省 high、使用冻结策略，不自动重试/切模型），授权预算还受父 Batch 余量约束；不会创建编码 Run 或重置原计数。
Core 独立校验修改路径、保护其他源码/refs/index，确认进程停止后运行组合检查、受控提交、继续冻结合并顺序并重新验证。
新候选保留原冲突候选与失败操作；ready_for_phase_approval 仍需阶段人工批准，不自动合并 main 或 push。
后续再遇冲突、检查失败、停止不确定或 Host 中断时保留现场；未知执行不重发，先查询原 commandId。通用 Batch reconcile 入口尚未提供，不要清理锁/worktree 或直接修改数据库。
