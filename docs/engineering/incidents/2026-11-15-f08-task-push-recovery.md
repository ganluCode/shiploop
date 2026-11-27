# F08 已提交 Task 的推送恢复

## 已核实现场

- Run `38b4996f-1e5a-482e-a7fe-b14d06fc0314` 为 paused / auto_push_push_git_failed。
- T003 的 Attempt `9de4a869-300b-4205-bc02-0bfc7e45ba04` 为 verifying；Session 已停止，检查通过。
- 本地受控提交为 `495af583c059534e89410e144dd821c3dce892c3`；只读远端查询仍为上一提交 `8fa7a3273c899dea5c42b207681b9d20b7eb0204`。
- 旧错误对应 Debug 文件已轮转，不能从现有记录推断当时是网络、认证还是服务端拒绝。

## 根因

Task completion 在 commit/push 后才结算验证观察和释放资源。push 报错会留下 stopped verifying Attempt 和三条占用；普通 resume 因 occupancy_unresolved 拒绝，task continue 又要求此前已保存的观察。直接重启还会把这个已提交 Task 当作一般中断推进 fence 并退回 pending，可能重跑编码。

## 修复边界

- 启动恢复只对精确匹配成功本地提交、通过检查、stopped Session、同 Task/version/owner 的待推送记录保留 Attempt；资源及 dispatch 仍隔离，不自动成功或启动模型。
- Run 级显式 resume 在任何恢复副作用前核对 revision，然后验证历史制品、原提交现场、当前源码、停止证据、审批/预算和 dispatch 所有权。
- 仅补同一远端/分支/提交的非强制 push，确认远端 SHA 后完成原 Attempt，并释放资源、claim/slot。重试失败仍保持隔离；不会增加编码 Attempt/Runtime，也不重置预算。
- 历史自动检查未保存 Node 环境身份时，不推测环境不变：先重跑同一冻结局部检查，保存独立 TaskPush.revalidate 批次；失败时不推送、不放行。
- 新自动检查保存 runner/nodeVersion/platform；新增 task.push 进程停止记录。
- 模型配置同步更新默认配置，下一 Task 在认领前重新解析；已经认领的 Attempt 保持固定策略。无需为默认模型更新取消 Batch，详见 `../task-model-hot-update.md`。
- 通用 HostClient `submitCommand` 的 `execution.resume` 支持 Run 目标 `payload.recoveryOnly=true`：仍校验 revision、停止和占用，只恢复待推送结算，保持 paused，不创建 dispatch 意图或调用模型。成功后重新运行启动恢复事实核验，不能仅清除内存门禁。

## 验证

`test/modules/verification/task-push-recovery.test.ts` 使用临时真实 bare Git 远端、拒绝 hook 和 Fake Runtime，覆盖 push 失败、重启保留身份、CAS 拒绝、重复失败不释放、显式恢复、历史环境重验和重复恢复；无真实模型调用。

源代码和离线回归不代表生产已恢复。部署、生产推送及模型选择需以当前 Host/Run/远端证据另行记录。

## 本轮部署现场（2026-11-15 00:08，Asia/Shanghai）

- 构建和产物 smoke、665 文件架构边界检查通过；最新恢复定向回归 2 文件 12 项通过，其余相关验证/推送/恢复回归已定向执行。
- 正式 stop 确认旧 Host 退出、锁可取得、discovery 移除，再正式 start；新 Host `45d7d6db-66c2-45f8-981e-aad60f949d57` ready。
- Debug 保持开启，dropped=0、writeFailures=0。F08 保持 paused、revision=72；原 T003 Attempt 保持 verifying / executionVersion=1，三条租约隔离，未退回 pending。
- F09 仍 queued / dependency_pending；全库 runtime_start_reservations 仍为 75，没有新增模型启动。
- **尚未发送生产 resume，也未补推送。** 新默认 medium/high 为 `wlb/gpt-6.1-sol`，原 Batch 剩余任务仍冻结 `zai-coding-cn/glm-5.3`；等待明确是保留原冻结策略继续，还是正式迁移剩余任务后再运行。不能修改旧快照来假装配置已生效。

## 后续处理（2026-11-15）

- recoveryOnly 命令 `6fdb36ec-e952-455e-a878-30e7966d7021` 已完成：T003 的原提交推送成功，Task passed，Runtime 总启动记录仍为 75。
- 随后错误地采用“取消旧 Batch 再切模型”方案，正式取消命令 `04b2bdca-7474-4910-908c-72d680809d81` 已提交。取消事实保留；这是操作方案错误，不是用户要求的日常热更新流程。
- 用户再次明确：正在执行 Task 不变，下一 Task 使用最新配置。本轮修复该行为，双 Task 同 Batch 测试通过。此次已取消 Batch 的剩余工作需要正式重新授权，继续保留原集成目标 SHA、已完成任务、原历史和剩余额度。

## 恢复结果（2026-11-15 09:54，Asia/Shanghai）

- 已构建、重启，Host `1063522c-d14a-4391-9677-058479a29b81`，PID 50403。Debug 保持开启。
- `task.strategy.reapply` 命令 `6cda5e5a-ac8a-4a41-b7e3-4fbe13ec2247` 将 11 个无 Attempt 的 pending Task 恢复为跟随项目默认配置，已通过 Task 未改写。
- 新 Batch `3482636c-e741-4103-a074-0d3624da259e`，start 命令 `2d0cfbef-2bdd-4ce0-9efa-ea26287fe891`。仅新建 F08/F09 两个继续执行 Run，Task 历史与原 Batch 计数保留。原剩余总 Attempt 77、Runtime 76、无进展 2 与截止时间沿用；每 Run 保守限制为 31 次 Attempt、24 小时，未重新给予原始完整额度。
- F08 Run `d16fbf8e-8b30-4471-994c-37823e845725`，F09 Run `25d0a3d8-a4c1-45ae-9f7a-6c59400f2899`。两者集成授权仍固定 `3041d9eb6256b2419126c15d41f5fca6d4d68e24`，未混入源目录新 HEAD。
- F08 `task-009`（显示编码 P01-F08-T004）Attempt `f63d89ab-89bd-4520-b3ad-fb979426214e`，Session `868938e4-fee4-4455-91f9-d5ae374154af` 在北京时间 09:52:31 started，实际选择 `wlb/gpt-6.1-sol`。之后已有 tool_started 与录制水位 96，证实进入模型工具循环。进度 8/9；F09 按 DAG 等待 F08。
- 飞书 Task 启动通知 event_sequence 1269 为 delivered，models 为 `wlb/gpt-6.1-sol`。
- 流程日志：`logs/batches/3482636c-e741-4103-a074-0d3624da259e.log`；Debug：`logs/debug/3482636c-e741-4103-a074-0d3624da259e.jsonl`。
- 本次还修复了重应用预览协议不接受合法 `taskEdit` 来源键而返回 HTTP 500 的问题。双 Task 热更新、停止后重应用、基线保留、协议回归和构建通过，未跑全量测试。源码尚未提交或 push。

## 后续恢复与验收（2026-11-15 12:23，Asia/Shanghai）

- 修复跨 Run/Batch 的有效 Task 来源读取，统一用于 Feature 停止、收尾、仅收尾重验和下游交付；证据保持原始身份，不改写旧 Run。
- 正式 resume 可重新准备无验收证据的前置 blocked 收尾，保持原 owner/修复计数；当前租约承担写入授权。历史进程核对使用被动观察，避免旧终止缓存影响新收尾。
- F08 正式 resume 后 Feature 检查已通过，Git no_change；远端读取超时导致原 Run failed。独立只读查询随后确认远端 `37db22ae4e380a60238ccf5fee19a76d42d6ccdd`。
- 新增正式收尾历史 claim/slot/资源恢复，并接入启动恢复。完整停止、工作区、所有权和 CAS 核验后记录恢复制品并释放；停止未知不释放。复用现有保留流程恢复被启动 fence 隔离的工作区。
- 正式预算修订只将 maxRuns 从 2 增至 4，其他限额、累计用量及截止时间不变。第一个仅收尾 Run 因工作区恢复后的 revision 变化而 failed，保留该事实。
- F08 最终收尾 Run `c7e8641d-f081-4f3c-b106-2f27ec231fba` 已 succeeded / feature_finalized，时间 `2026-11-15T04:14:45.832Z`。所有 9 个编码 Task 保持通过，无新增编码 Runtime。
- F09 自动启动，使用 `wlb/gpt-6.1-sol`，首次 SDK 请求返回 `Request timed out.`，当前分类为 unknown / category_not_switchable。通过正式 resume 命令 `36ba7468-211a-4f27-87a7-3494243cd654` 恢复同一 Run；12:23 心跳已是 tool_finished、watermark=32。
- 最新 Host `34973dc1-67dd-46af-afe8-c1c76368e59a`；日志仍使用当前 Batch 路径。源码未提交/push，未跑全量测试。局部恢复组 26 项、热更新 4 项、来源校验 8 项、被动停止与恢复 8 项、逐 Task 收尾来源 2 项以及新增收尾资源端到端回归通过；构建 smoke、类型与 669 文件边界通过。

### 明确保留的后续项

- SDK 文本 `Request timed out.` 的分类已补齐：来自 SDK/transport 的请求超时归 transient_connection；外层 deadline/取消/工具失败维持优先。分类与真实 Pi Stream 包装回归 21 项通过；部分输出不重放。
- F08 工作区 cleanup 因 push_not_confirmed 保留。真实远端已确认正确，但旧失败 push 记录仍保留 unknown；不要直接改库或据此删除工作区。
- 并发 Batch 整体 resume 目前仍要求逐 Run；已有验收证据的 blocked/reconcile_required 不自动清空。

## F09 再次暂停与超时分类修复（2026-11-15 13:05）

- F09 T010 第二个 Attempt 已成功完成 23 次模型请求；随后 Connection error 被正常重试，下一请求的 SDK `Request timed out.` 未被识别，导致 unknown/non_retryable_category，最终 paused/category_not_switchable。Session 正常停止，租约已结算。
- 新增现场原文回归先验证失败，再补 SDK/transport 请求超时分类为 transient_connection。显式外层超时、取消、工具失败优先级不变；部分输出不重放。分类与 Pi Stream 请求重试共 21 项通过，类型检查、构建 smoke 和 diff 检查通过，未跑全量测试。
- 新 Host `0d266deb-2810-4cc6-9a59-c977166d0563`；resume 命令 `7401a3ec-be48-4763-83d8-8118346fa49c` 恢复原 F09 Run，revision 11→12。13:04:41 已有 Session started，保持最新有效模型配置，未新建 Batch 或改写旧证据。
