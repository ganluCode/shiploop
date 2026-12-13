# 从 PRD 到 Phase 交付的执行判断清单

核对日期：2026-11-26。用途：按业务顺序查询核心链路的判断输入、分支和恢复入口。非生产实时状态，不表示项目已通过验收。

本清单覆盖影响业务流转的元数据、配置、环境与外部证据，不展开函数局部变量。表内“分支”是行为分类，斜线组合的描述不代表一个稳定错误码。精确错误码以对应 ports 枚举和正式接口响应为准。

## 1. 执行顺序

1. 准备 PRD、架构、技术设计和可选 UI 设计制品。
2. 创建 Phase，创建 Feature，登记需求引用和 Feature DAG。
3. 启动 Planner，生成候选，核对并批准正式计划。
4. 补齐项目执行配置，preview，提交单 Feature 或多 Feature Batch。
5. 调度就绪 Feature：准备依赖基线、工作区，按 Task DAG 执行。
6. 每个 Task：执行 → 停止确认 → 局部检查 → 按政策提交/推送 → 下一个就绪 Task。
7. Feature：全部 Task 通过 → Feature 检查 → 必要时自动修复并重验 → 满足审批项 → 正式提交/推送和交付。
8. 多 Feature：已交付前驱形成后继基线；Batch 叶子完成后自动组合、检查，生成候选。
9. Phase：核对整个 Phase 的叶子覆盖与组合证据 → 人工批准交付。
10. 需要时显式合并目标主分支、清理工作区；进入下一 Phase。新增 Feature 则重新核对范围、DAG 和授权。

**Git 合并不是固定只出现一次。** Task 的 commit 在局部检查之后；Feature 交付在 Feature 验收之后；依赖组合在后继开始前；Batch 末尾还有组合验收。Phase 人工放行不等于自动合并 main。

## 2. 所有写命令的共同判断

| 判断输入 | 通过 | 其他分支 |
| --- | --- | --- |
| dataRoot、目录访问权限、Host lifecycleState、writer fence、schema/protocol、调用身份 | 连接同一数据根的可用 Host | 环境/认证/协议错误则拒绝；启动恢复未完成则等待或阻塞。沙箱 EPERM 不证明 Host 停止或锁损坏。 |
| commandId、请求摘要、历史 receipt | 新命令执行；相同 ID 和相同请求重放原回执 | 相同 ID 不同请求拒绝；查询不到回执不能推断已执行。 |
| projectId、phaseId、featureId、归属、status、expectedRevision | 身份和 CAS 一致后提交 | 跨项目、状态不允许、revision 漂移则拒绝，重新读取后判断。 |
| 实际进程身份、停止证据、资源 owner/version、lease state | 授权与写入边界可核验 | 活动、未知、隔离、外来占用分别等待或拒绝；不能仅凭无 PID、无 Session、时间超时释放。 |

## 3. PRD、Phase、Feature

| 顺序 / 动作 | 判断变量或证据 | 判断与分支 |
| --- | --- | --- |
| 01 准备 PRD | 文档路径、项目归属、文档版本、制品 ID/hash、requirementsRefs/sourceRefs | 文档放统一制品目录并通过正式入口建立引用；只有 Markdown 文件不等于 SQLite 已登记。缺失、路径漂移、hash 不符时补齐引用，不能靠文件名猜身份。 |
| 02 创建 Phase | project.status、phase 标题/标识、命令身份、项目 revision（以接口要求为准） | 项目可用则创建；已有 Phase 应读取复用，重复命令重放；非法输入/冲突拒绝。此时不启动模型。 |
| 03 创建 Feature | phase.status、feature 元数据、需求引用、phase revision | Phase open 且归属正确则创建；closed/archived、CAS 变化、引用不合法拒绝。创建 Feature 不等于创建运行工作区或批准计划。 |
| 04 设置 Feature DAG | featureId/dependsOnId、节点归属、依赖边 revision、环、自依赖、缺失节点 | 合法无环则保存；非法图拒绝。无依赖走授权目标基线；单前驱可复用正式交付 SHA；多前驱需组合。执行顺序不替代依赖边。 |

## 4. Planner 与计划批准

| 顺序 / 动作 | 判断变量或证据 | 判断与分支 |
| --- | --- | --- |
| 05 Planner 授权 | project active、phase open、feature.status/revision、同 Feature 活动 Run、活动 planning context、需求制品、基线占用 | 满足则创建独立规划 Batch/Run/context，先 queued；同 Feature 活动执行或上下文、终态 Feature、引用错误则拒绝。不同 Feature 不受 DAG 执行依赖限制，认领时 Planner 与编码共用项目 maxConcurrentWorks；隔离槽位仍计入。编码计划已批准不是 Planner 的必要前提。 |
| 06 Planner 基线和资源 | repositoryBinding revision/身份、冻结 codeBaseline/headCommit、路径和 Git 对象、规划资源租约、Host 可派发状态 | 正确则准备固定提交的 detached 规划快照；绑定变化、未知旧写入、路径冲突拒绝或排队。修复绑定后不能另造重复 Run 掩盖旧占用。 |
| 07 Planner 模型与输入 | purposeStrategies.planner、生效 provider/model、认证和模型注册、可选 thinking、预算、PRD/架构/设计引用、verificationCatalog | 配置与输入可用则启动 Session；模型启动错误按分类重试/备用或暂停。thinking 未配置不额外强制 off。ready 认证检查不代表供应商必然接受请求。 |
| 08 候选生成/提交 | context 状态与目标 revision、候选格式、Task ID/依赖、complexity、labels、开发语言数组、每个 Task 的测试意图、冻结目录及当前有效检查政策 | 提交前预演逐 Task 检查注册，发布后绑定前再次重核。缺项、空静态审阅、无受信运行器、检查不可用则返回 reason/field，保留 open context 供 Planner 修正重交；旧格式也不豁免。预演不写正式计划或检查政策，真实绑定由审批事务保存。语言和标签是规划输出规范，不应混同为所有历史记录的硬门禁。 |
| 08a Planner 结束验收/返工 | Runtime 正常完成、录制与停止确认、候选身份/摘要/DAG、当前检查政策、持久提交诊断、maxCodeAttempts、Run/Batch 预算及暂停/取消意图 | 未提交有效候选且属于内容问题，同 Run/Task 新建 Attempt，并冻结上一轮 reason/field/证据到输入。复用 maxCodeAttempts（含首次、默认 3）；次数或预算耗尽暂停。配置故障、已发布候选政策漂移或停止不确定不自动返工。中间返工不发终态失败通知，最终暂停才通知；人工计划审批不变。详见 [Planner 返工](../planner-rework.md)。 |
| 09 候选/正式计划审批 | candidateId/revision、目标 Feature revision、planDigest、checkPolicyDigest、审批决定、正式 Task 与检查映射 | 批准后正式计划可供 run；拒绝则修订/重规划；计划或检查政策漂移后旧批准不再自动有效。候选决定与 Feature 正式计划批准按当前命令结果核对，不能把“模型写完文件”当批准。 |
| 10 失败规划恢复 | Run 状态、context/candidate 状态、准备进程启动/停止日志、Runtime 预占、Session、租约与工作区 | 可恢复状态走原 Run resume；失败终态按正式 retire/replan 路径处理。无启动与写入的正面证据才可结算；未知停止继续隔离。保留失败 Run、Attempt、Session 和候选。 |

## 5. Run 授权、调度与依赖基线

| 顺序 / 动作 | 判断变量或证据 | 判断与分支 |
| --- | --- | --- |
| 11 静态预检 | confirmed Profile/模块、Task executionConfig、provider/model/凭据、工具可用性、需求制品、Task/Feature 检查定义、确认的 gitIdentity、交付政策 | 齐全则继续；缺配置列明原因。空检查不能代替通过，未确认身份不能直接用于提交。 |
| 12 Preview | featureIds、Feature 批准摘要、DAG 和依赖闭包、代码/绑定身份、预算、有效设置 | authorization_ready 才可据此提交；阻塞项修正后重做 preview。preview 不启动模型、不保证提交时事实未变。 |
| 13 Start Batch/Run | previewDigest、当前输入/计划/策略摘要、活动 Run、预算提案、commandId | 再核对通过则持久化 Batch/Run；重复请求重放，冲突范围拒绝。accepted/queued 不代表已启动 Session。 |
| 14 预算 | maxRuns、maxTotalAttempts、maxRuntimeStarts、maxNoProgressRuns、deadline、Run 时间/Attempt 限额，以及配置的 Token/费用限额与累计值 | 动作所需额度足够则继续；耗尽暂停/拒绝。恢复同一 Run 不应额外消费新 Run 名额；retry-final 创建新 Run 才检查新名额。不重置累计历史。 |
| 15 派发 | Run/Batch status、purpose、pauseRequestedAt、Host quiesce/recovery、maxConcurrentFeatures/maxConcurrentWorks、claim/slot、资源键与租约 | 可调度且有槽位则认领；无槽位正常等待；暂停/取消停止派发；隔离或未知 owner 阻塞。Feature 并发上限和工作任务上限分别生效。 |
| 16 前驱交付 | feature_dependencies、前驱 delivery/status、Git operation receipt、commit/tree、检查证据、冻结边和批准 | 前驱未完成则正常等待；失败或证据无效则阻塞。Feature completed 单字段不足以证明后继可运行。排除 Batch 收尾借用 Feature 的记录。 |
| 17 基线选择/合并 | 授权 targetBaseline、前驱交付 SHA、祖先关系、integrationPlan/inputDigest、verificationScope、现有分支与 HEAD | 无前驱消费授权基线；单前驱且可证明完整复用时用交付 SHA；否则确定性组合。冲突走 GitAgent 专用授权；检查失败走原候选复验；未知停止保留现场。不会因为主目录当前分支改变就任意替换冻结基线。 |
| 18 工作区准备 | run_execution_baselines、branch/baseCommit、仓库绑定、canonicalPath/gitCommonDir、managed_workspace status/revision、Git 注册、目录存在/脏状态 | 安全则创建/复用；分离 HEAD 源可按固定提交准备。目录或已有分支冲突拒绝。准备失败、确证从未创建且无 Runtime/写入时，原 Run 可重新准备；存在文件或停止未知不得释放。 |

## 6. Task 执行循环

| 顺序 / 动作 | 判断变量或证据 | 判断与分支 |
| --- | --- | --- |
| 19 选择就绪 Task | Task status、dependsOn、manual_block、历史通过证据、Task/Run/Batch 预算、slot/lease | 前置 Task 有效通过才认领；无就绪但有活动任务则等待；失败/人工阻塞则相应停止；全部通过进入 Feature 验收。 |
| 20 冻结本次调用 | Task 身份、executionVersion、当前有效模型策略、fallback 列表、语言规范、AGENTS/选定 Skills、输入制品 ID/hash | 新 Task 按生效配置选择并冻结本次输入；活动调用保持原身份。配置变化按正式同步与消费者生效规则处理，不改写历史 Attempt。 |
| 21 模型与工具 | Session/Invocation、provider 响应、工具权限/授权目录、工具退出码、超时/取消、供应商输入输出能力 | 成功则等待停止并验收；测试或工具失败可反馈模型；连接/服务端/认证等错误按 retry/fallback 配置处理；不可重试或耗尽则暂停/失败。ShipLoop 不额外对模型请求硬塞固定输入输出上限，但工具输出仍可有界截断。 |
| 22 短暂重试/降级 | transient_retry_attempts/backoff、错误分类、fallback_on_*、备用模型顺序、停止证据、剩余预算 | 可重试则退避；耗尽且允许则切下一备用；不允许或无备用则停止。未知进程状态不能启动并行替代写入。 |
| 23 Task 验收 | 正式绑定的局部 check keys、受测 codeDigest、策略摘要、测试收集协议、退出码、报告/产物、执行停止状态 | 检查真实通过才置有效 passed；失败进入返工/停止；无测试收集或协议损坏为未通过，不以退出 0 冒充。不得静默退回全仓测试。 |
| 24 Task 提交/推送 | commitMode、已确认 gitIdentity、允许路径、检查/批准证据、HEAD/index/tree、Git 锁、auto_push、remote、push receipt | 按政策 commit；auto_push 开启才执行所需推送；已完成操作复用回执。提交/推送失败保留代码，走对应恢复，不重跑已通过编码。结束后回到 19。 |

## 7. Feature 验收与交付

| 顺序 / 动作 | 判断变量或证据 | 判断与分支 |
| --- | --- | --- |
| 25 Feature 收尾资格 | 所有 coding Task 的有效结果、当前计划摘要、历史 Run 的 Task 证据、活动 writer、停止确认、资源所有权 | 全部通过且无未停止写入才进入 Feature 检查；不能仅因当前 Run 没记录历史 Task 就重跑任务。未完成等待，未知写入隔离。 |
| 26 Feature 检查 | featureChecks、受测提交/代码摘要、政策摘要、必需报告、模块装配/契约检查 | 通过进入交付；失败且允许自动修复进入 27；检查环境不完整返回具体原因。Feature 检查应覆盖本 Feature，而非默认全仓。 |
| 27 自动修复循环 | enabled、provider/模型策略（缺省 high）、最大修复次数（缺省 3）、已用次数、父 Batch 实际预算、修复授权/停止证据 | 有授权和剩余次数则修复后回 26；次数耗尽、模型/环境失败或父预算不足则停止。Feature 修复授权不等于 Git 合并冲突修复授权。 |
| 28 审批与交付 | 未解决 approval/block items、Feature 最终政策、检查证据、commitMode、gitIdentity、HEAD/tree、auto_push、remote 回执 | 机器检查与现有审批要求满足后正式提交/推送并登记交付；有真实人工事项则等待。计划审批、Feature 事项和 Phase 最终人工批准是不同对象。 |
| 29 释放/清理 | 所需 push 是否确认、工作区干净、停止证据、cleanup 政策、归属 revision、保留原因 | 满足才安全清理 worktree；cleanup_disabled 或其他保留原因可保留，不等同交付失败。不删除仍有未提交内容或未知写入的目录。随后唤醒后继/其他就绪 Feature。 |

## 8. Batch 组合、Phase 验收与下一轮

| 顺序 / 动作 | 判断变量或证据 | 判断与分支 |
| --- | --- | --- |
| 30 自动 Batch 收尾 | Batch 范围、成员完成/交付、当前 DAG 叶子、批准输入覆盖、已有候选/操作、扫描与唤醒状态 | 条件齐备后自动组合；成员未完成等待；已有进行中操作查询/恢复，不重复合并。Batch 成功不单独证明整个 Phase 完整。 |
| 31 确定性组合检查 | candidateId/revision、叶子 commit/tree、固定输入摘要、mergeOrder、Git 操作、verificationScope、安装依赖与锁文件、停止/资源证据 | 无冲突则组合并执行检查；冲突需专用修复授权；缺依赖走受控准备或阻塞；未知停止隔离。node_modules 存在不等于安装完整。 |
| 32 Batch 复验 | 原候选 blocked、integration succeeded、verification failed/inconclusive、候选/Batch CAS、原提交或直接后继修复提交、clean、叶子祖先、原检查范围 | 正式 finalize 的 reverify 参数只跑原组合检查，不再 merge、不重跑 Feature；保留旧失败候选。来源/CAS/停止不满足拒绝；通过生成可供 Phase 审批的新候选。 |
| 33 Phase 验收 | phase revision/status、完整 Feature DAG/叶子、获准 Batch、candidate revision、输入覆盖、integration SHA/tree、验证证据、预算/停止摘要、manualBlock | 全阶段覆盖和证据有效才允许人工批准；范围缺叶子/新加 Feature 不在候选、摘要漂移、检查失败则拒绝并指向补齐/复验。不可用“最后一个 Feature 完成”代替 Phase 验收。 |
| 34 下一轮 | Phase delivery 状态、主分支合并意图、目标 HEAD/remote、下一 Phase 输入、追加 Feature 的新 DAG/批准 | Phase 放行后是否合并 main 按显式 Git 流程处理。新 Phase 重走 01–33；当前 open Phase 追加 Feature 重走创建/规划/批准并重算集成范围，不修改历史候选伪造覆盖。 |

## 9. 任意阶段停止后的选择

| 当前事实 | 正式路径 | 必核变量 |
| --- | --- | --- |
| queued，前驱/槽位未就绪 | 等待，查询具体 gate | 前驱、资源持有者、slot、Host 活动；不要重复 start |
| queued，依赖组合检查失败 | execution reverify-integration 对应入口 | integration_reverification_required、原操作/候选、受测 SHA、冻结检查范围、CAS、停止证据、资源重新授权 |
| paused/interrupted 且满足恢复条件 | resume 原 Run | 原 Run/Batch 状态、预算、停止确认、工作区、当前授权/输入和资源归属 |
| 仅提交/推送失败 | 对应正式恢复/收尾路径 | 已通过 Task 和检查证据、Git 操作意图/回执、实际本地与远端 SHA；不重新编码 |
| 终态失败，存在可重试收尾 | retry-final | 原 finalization、范围、停止/代码证据、新 Run 名额；不能 resume 终态 Run |
| cancelling/pausing 未结算 | 核实停止与控制收尾 | 准备进程 ledger、Runtime 预占、Session、租约/dispatch；未知状态保留现场 |
| 失败 Planner 的旧 context 阻塞 | planning retire/replan 或相应正式恢复 | 项目归属、revision、Run 终态/停止证据、candidate/context、资源所有权；保留历史 |

## 10. 源码与图的维护索引

源码路径均相对仓库根目录。此清单以业务判断分组，不承诺所有底层异常码逐项列举。

| 清单阶段 | 主要源码位置 | 现有图 gate |
| --- | --- | --- |
| Phase/Feature/DAG | packages/core/src/application/phase-lifecycle.ts、feature-phase.ts、feature-plan-import.ts；相关 ports 命令校验 | 原图从执行授权开始，这部分由本清单补充 |
| Planner/批准 | packages/core/src/application/planning-start.ts、planning-input-prepare.ts、planning-candidate-decision.ts、feature-plan-decide.ts、plan-approval-verification.ts | 原图未完整展开 Planner，这部分由本清单补充 |
| 授权与调度 | packages/core/src/application/execution-preview.ts、execution-start.ts、work-scheduler.ts；adapters/execution-preflight.ts、work-execution.ts | authorization、preflight、new-run-budget、dispatch-current、slots |
| 基线与依赖 | packages/core/src/adapters/dag-integration.ts、sqlite/dag-integration-context.ts、fs/feature-worktree-preparer.ts | dependency-ready、baseline-ready、integration-*、worktree-ready |
| Task | packages/core/src/application/task-dag.ts、execution-input-prepare.ts；adapters/work-task-verification.ts；packages/host/src/runtime/production-pi-runner.ts | task-ready、runtime-*、route-retry、task-verified、git-ready、push |
| Feature | packages/core/src/application/feature-closeout.ts；adapters/feature-closeout.ts、finalization.ts | all-tasks、feature-verified、auto-fix、feature-approval |
| Batch/Phase | packages/core/src/application/batch-finalization-runtime.ts、batch-leaf-finalization.ts、phase-delivery-approval.ts；adapters/batch-delivery.ts、batch-reverification.ts | batch-ready、integration-check、phase-approval |
| 停止/恢复 | packages/core/src/application/execution-resume.ts、execution-stop-control.ts、finalization-retry.ts；相关 ports 原因枚举 | stopped、resume、startup-stop、retry-final、cleanup |

## 11. 三种 Runtime 的共用链路

Pi、Codex、Claude 共用 Core 的 Run/Attempt/Session、预算、租约、DAG、验证、Git 与恢复事实，Host 只负责可信装配和原生进程。Planner、Task、Feature 修复、并发集成、停止/恢复与通知的实际入口，以及 Runtime completed、Task passed、Feature delivery、人工批准的区别，见 [三 Runtime 执行链路与完成语义](harness-runtimes.md)。该页是源码行为说明，不表示任何真实 CLI、模型、飞书或 Phase 已执行。

更新规则：修复哪个业务阶段，就更新对应表行的变量、分支和恢复动作；新增精确拒绝码同步图字典和校验覆盖。对旧图的 STALE 必须审阅实际语义后才能记录新快照，不能仅刷新 hash 让检查变绿。

截至本次补清单，原交互图仍有源码漂移和 resume 原因遗漏，尚未整体重新审阅；本次不把它标记为已同步。查真实执行时先看正式状态，再用本清单定位阶段、用 Debug gate/原因定位实现。
